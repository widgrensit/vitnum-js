import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import {
  Client,
  type ClientOptions,
  type Event,
  EventIdConflictError,
  type Fetch,
  InvalidEventError,
  RefusedError,
  Source,
  UnauthorizedError,
  type UnavailableError,
} from "../src/index.js";
import { KEY, type Running, reply, start } from "./server.js";

const SYSTEM = "claims-triage";
const HEX = /^vitnum-[0-9a-f]{32}$/;

type Body = Record<string, unknown>;
type Answer = (body: Body) => [number, unknown] | Promise<[number, unknown]>;

interface Fake {
  posted: Body[];
  answer: Answer;
}

const servers: Running[] = [];

after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

function receipt(interval?: number | null): Answer {
  return (body) => [
    201,
    {
      event_id: body.event_id,
      sequence_num: 1,
      event_hash: "ab".repeat(32),
      heartbeat_interval: interval,
    },
  ];
}

function event(eventId: string, extra: Partial<Event> = {}): Event {
  return {
    eventId,
    aiSystem: SYSTEM,
    kind: "model.call",
    occurredAt: "2026-12-26T09:00:00Z",
    ...extra,
  } as Event;
}

// A source talking to the fake server; `fake.answer` can be changed at any time.
async function serve(answer: Answer = receipt(), options: Partial<ClientOptions> = {}) {
  const fake: Fake = { posted: [], answer };
  const server = await start(async (req, res) => {
    const body = JSON.parse(req.body.toString()) as Body;
    fake.posted.push(body);
    const [status, json] = await fake.answer(body);
    reply(res, status, json);
  });
  servers.push(server);
  const client = new Client({ url: server.url, key: KEY, attempts: 1, ...options });
  return { fake, client, source: new Source({ client, aiSystem: SYSTEM }) };
}

// The same over an injected fetch, for tests that send thousands of events.
function local(answer: Answer, options: Partial<ClientOptions> = {}) {
  const fake: Fake = { posted: [], answer };
  const fetch: Fetch = async (_url, init) => {
    const body = JSON.parse(new TextDecoder().decode(init.body)) as Body;
    fake.posted.push(body);
    const [status, json] = await fake.answer(body);
    return new Response(JSON.stringify(json), { status });
  };
  const client = new Client({ url: "https://h.example", key: KEY, attempts: 1, fetch, ...options });
  return { fake, client, source: new Source({ client, aiSystem: SYSTEM }) };
}

function numbers(fake: Fake, kind?: string): number[] {
  return fake.posted
    .filter((b) => kind === undefined || b.kind === kind)
    .map((b) => b.source_seq as number);
}

function pairs(fake: Fake): [unknown, number][] {
  return fake.posted.map((b) => [b.kind, b.source_seq as number]);
}

async function until(done: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) assert.fail("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

const refuseBad: (then: Answer) => Answer = (then) => (body) =>
  body.kind === "bad.kind"
    ? [400, { error: "invalid_event", field: "kind", code: "invalid_kind" }]
    : then(body);

describe("source", () => {
  it("numbers events from 1 under a random base32 id", async () => {
    const { fake, source } = await serve();
    for (const id of ["a", "b", "c"]) await source.send(event(id));
    assert.deepEqual(numbers(fake), [1, 2, 3]);
    assert.deepEqual(
      fake.posted.map((b) => b.source),
      [source.id, source.id, source.id],
    );
    assert.match(source.id, /^[a-z2-7]{26}$/);
    assert.equal(source.aiSystem, SYSTEM);
  });

  it("makes ids from the whole alphabet, random in every position", () => {
    const { client } = local(receipt());
    const ids = Array.from({ length: 60 }, () => new Source({ client, aiSystem: SYSTEM }).id);
    assert.ok(ids.every((id) => /^[a-z2-7]{26}$/.test(id)));
    for (let p = 0; p < 26; p++)
      assert.ok(new Set(ids.map((id) => id[p])).size >= 2, `column ${p}`);
    assert.equal(new Set(ids.join("")).size, 32);
  });

  it("keeps the number of an event sent again after an unavailable error", async () => {
    const { fake, source } = await serve(() => [502, {}]);
    const error = await rejection(source.send(event("a")));
    assert.equal((error as UnavailableError).reason, "status_502");
    fake.answer = receipt();
    await source.send(event("a"), { signal: AbortSignal.timeout(5000) });
    await source.send(event("b"));
    assert.deepEqual(
      fake.posted.map((b) => [b.event_id, b.source_seq]),
      [
        ["a", 1],
        ["a", 1],
        ["b", 2],
      ],
    );
  });

  it("records a refused event's number as vitnum.refused", async () => {
    const { fake, source } = await serve(refuseBad(receipt()));
    const error = await rejection(source.send(event("a", { kind: "bad.kind" })));
    assert.ok(error instanceof InvalidEventError);
    await until(() => numbers(fake, "vitnum.refused").includes(1));
    await source.send(event("b"));
    const filler = fake.posted.find((b) => b.kind === "vitnum.refused") as Body;
    assert.match(filler.event_id as string, HEX);
    assert.deepEqual(Object.keys(filler).sort(), [
      "ai_system",
      "event_id",
      "kind",
      "occurred_at",
      "source",
      "source_seq",
    ]);
    assert.deepEqual(pairs(fake).at(-1), ["model.call", 2]);
  });

  it("fills only numbers the server refused with a 4xx", async () => {
    const answers: Record<string, [number, unknown]> = {
      seq: [409, { error: "source_seq_conflict" }],
      key: [401, {}],
      taken: [409, { error: "event_id_conflict" }],
      down: [500, {}],
      edge: [499, {}],
      closed: [409, { error: "source_closed" }],
    };
    const { fake, source } = await serve((body) =>
      body.kind === "model.call"
        ? (answers[body.event_id as string] as [number, unknown])
        : receipt()(body),
    );
    const errors: unknown[] = [];
    for (const id of Object.keys(answers)) errors.push(await rejection(source.send(event(id))));
    await until(() => numbers(fake, "vitnum.refused").length >= 4);
    await sleep(100);
    assert.deepEqual(numbers(fake, "vitnum.refused").sort(), [2, 3, 5, 6]);
    assert.ok(errors[1] instanceof UnauthorizedError);
    assert.ok(errors[2] instanceof EventIdConflictError);
    assert.deepEqual(
      [(errors[5] as RefusedError).status, (errors[5] as RefusedError).code],
      [409, "source_closed"],
    );
  });

  it("refuses malformed events, reserved kinds and other AI systems before numbering", async () => {
    const { fake, client, source } = await serve();
    const bad: unknown[] = [
      { ...event("a"), occurredAt: undefined },
      event("b", { payload: { n: 1n } }),
      event("c", { kind: "vitnum.heartbeat" }),
      event("d", { aiSystem: "other" }),
      null,
    ];
    for (const e of bad) await assert.rejects(source.send(e as Event), TypeError);
    await assert.rejects(client.send(event("e", { kind: "vitnum.source_closed" })), TypeError);
    await source.send(event("f"));
    assert.deepEqual(pairs(fake), [["model.call", 1]]);
  });

  it("checks its options", () => {
    const { client } = local(receipt());
    for (const options of [null, "x", { client: {}, aiSystem: SYSTEM }, { client, aiSystem: "" }]) {
      assert.throws(() => new Source(options as never), TypeError);
    }
  });
});

describe("heartbeats", () => {
  it("are sent when nothing has been numbered for the interval", async () => {
    const { fake, source } = await serve(receipt(1));
    const got = await source.send(event("a"));
    assert.equal(got.heartbeatInterval, 1);
    await until(() => numbers(fake, "vitnum.heartbeat").includes(2));
    const beat = fake.posted.find((b) => b.kind === "vitnum.heartbeat") as Body;
    assert.match(beat.event_id as string, HEX);
    assert.equal(beat.payload, undefined);
    await source.close();
  });

  it("are put off by a new number", async () => {
    const { fake, source } = await serve(receipt(1));
    await source.send(event("a"));
    await sleep(600);
    await source.send(event("b"));
    await sleep(600);
    assert.deepEqual(numbers(fake, "vitnum.heartbeat"), []);
    await until(() => numbers(fake, "vitnum.heartbeat").includes(3));
    await source.close();
  });

  it("are learned from a filler's receipt", async () => {
    const { fake, source } = await serve(refuseBad(receipt(1)));
    await rejection(source.send(event("a", { kind: "bad.kind" })));
    await until(() => numbers(fake, "vitnum.heartbeat").includes(2));
    await source.close();
  });

  it("that do not arrive are sent again with the same number and body", async () => {
    const { fake, source } = await serve(receipt(1));
    await source.send(event("a"));
    fake.answer = () => [502, {}];
    await sleep(2500);
    const during = fake.posted.filter((b) => b.kind === "vitnum.heartbeat");
    assert.ok(during.length >= 2, String(during.length));
    assert.deepEqual(new Set(during.map((b) => JSON.stringify(b))).size, 1);
    assert.equal(during[0]?.source_seq, 2);
    let stored = false;
    fake.answer = (body) => {
      if (body.kind === "vitnum.heartbeat") stored = true;
      return receipt(1)(body);
    };
    await until(() => stored, 3000);
    await source.send(event("b"));
    const seen = [...new Set(numbers(fake))].sort((x, y) => x - y);
    assert.deepEqual(
      seen,
      Array.from({ length: seen.length }, (_, i) => i + 1),
    );
    assert.equal(fake.posted.find((b) => b.event_id === "b")?.source_seq, seen.at(-1));
    await source.close();
  });

  it("stop after close, even when a send lands later", async () => {
    let wake: () => void = () => {};
    const { fake, source } = await serve(async (body) => {
      if (body.event_id === "a") await new Promise<void>((r) => (wake = r));
      return receipt(1)(body);
    });
    const sent = source.send(event("a"));
    await until(() => fake.posted.length === 1);
    await source.close();
    wake();
    await sent;
    await sleep(1300);
    assert.deepEqual(pairs(fake), [
      ["model.call", 1],
      ["vitnum.source_closed", 2],
    ]);
  });
});

describe("waiting events", () => {
  it("are sent again on retry, lowest first", async () => {
    let fails = 2;
    const { fake, source } = await serve(
      refuseBad((body) =>
        body.kind === "vitnum.refused" && fails-- > 0 ? [502, {}] : receipt()(body),
      ),
    );
    await rejection(source.send(event("a", { kind: "bad.kind" })));
    await rejection(source.send(event("b", { kind: "bad.kind" })));
    await until(() => numbers(fake, "vitnum.refused").length === 4, 7000);
    const fillers = fake.posted.filter((b) => b.kind === "vitnum.refused");
    assert.deepEqual(
      fillers.map((b) => b.source_seq),
      [1, 2, 1, 2],
    );
    assert.equal(new Set(fillers.map((b) => JSON.stringify(b))).size, 2);
  });

  it("are at most 64 in flight", async () => {
    const held: (() => void)[] = [];
    const { fake, source } = local(
      refuseBad(async (body) => {
        await new Promise<void>((r) => held.push(r));
        return receipt()(body);
      }),
    );
    for (let i = 0; i < 100; i++)
      await rejection(source.send(event(`e${i}`, { kind: "bad.kind" })));
    await settle();
    assert.equal(numbers(fake, "vitnum.refused").length, 64);
    for (const wake of held) wake();
  });

  it("are capped at 1000, giving up the lowest", async () => {
    const { fake, source } = local(refuseBad(() => [502, {}]));
    for (let i = 0; i < 1001; i++) {
      await rejection(source.send(event(`e${i}`, { kind: "bad.kind" })));
      await settle();
    }
    const before = fake.posted.length;
    fake.answer = receipt();
    await source.close();
    const sent = fake.posted.slice(before);
    const fillers = numbers({ posted: sent, answer: fake.answer }, "vitnum.refused");
    assert.equal(fillers.length, 1000);
    assert.ok(!fillers.includes(1));
    assert.deepEqual(pairs({ posted: sent, answer: fake.answer }).at(-1), [
      "vitnum.source_closed",
      1002,
    ]);
  });

  it("are sent before the close, while the deadline allows", async () => {
    let slow = false;
    const { fake, source } = local(
      refuseBad(async (body) => {
        if (body.kind === "vitnum.refused") {
          // Blocks the event loop, so the send ends after the deadline.
          const end = performance.now() + (slow ? 80 : 0);
          while (performance.now() < end) Math.random();
          return [502, {}];
        }
        return receipt()(body);
      }),
      { deadline: 50 },
    );
    await rejection(source.send(event("a", { kind: "bad.kind" })));
    await rejection(source.send(event("b", { kind: "bad.kind" })));
    await settle();
    slow = true;
    const before = fake.posted.length;
    await source.close();
    assert.deepEqual(pairs({ posted: fake.posted.slice(before), answer: fake.answer }), [
      ["vitnum.refused", 1],
      ["vitnum.source_closed", 3],
    ]);
  });
});

describe("numbers awaiting a retry", () => {
  it("are capped at 10000, letting the lowest go", async () => {
    const { fake, source } = local(() => [502, {}]);
    for (let i = 0; i <= 10000; i++) await rejection(source.send(event(`e${i}`)));
    fake.answer = receipt();
    await source.send(event("e1"));
    await source.send(event("e0"));
    assert.deepEqual(
      fake.posted.slice(-2).map((b) => b.source_seq),
      [2, 10002],
    );
  });
});

describe("close", () => {
  it("sends vitnum.source_closed with the last number, once", async () => {
    const { fake, source } = await serve();
    await source.send(event("a"));
    await source.send(event("b"));
    await source.close();
    assert.deepEqual(pairs(fake).at(-1), ["vitnum.source_closed", 3]);
    assert.match(fake.posted.at(-1)?.event_id as string, HEX);
    const after = await rejection(source.send(event("c")));
    assert.equal((after as UnavailableError).reason, "source_closed");
    const again = await rejection(source.close());
    assert.equal((again as UnavailableError).reason, "source_closed");
    await source[Symbol.asyncDispose]();
    assert.equal(fake.posted.length, 3);
  });

  it("sends what is waiting first", async () => {
    let up = false;
    const { fake, source } = await serve(
      refuseBad((body) => (body.kind === "vitnum.refused" && !up ? [502, {}] : receipt()(body))),
    );
    await rejection(source.send(event("a", { kind: "bad.kind" })));
    await until(() => numbers(fake, "vitnum.refused").length === 1);
    await sleep(50);
    up = true;
    await source.close();
    assert.deepEqual(pairs(fake).slice(-2), [
      ["vitnum.refused", 1],
      ["vitnum.source_closed", 2],
    ]);
  });

  it("still fills a refusal from just before the close", async () => {
    const { fake, source } = await serve(refuseBad(receipt()));
    await rejection(source.send(event("a", { kind: "bad.kind" })));
    await source.close();
    const kinds = pairs(fake);
    assert.ok(kinds.some(([k, n]) => k === "vitnum.refused" && n === 1));
    assert.deepEqual(kinds.at(-1), ["vitnum.source_closed", 2]);
  });

  it("still fills a refusal that lands after the close", async () => {
    let wake: () => void = () => {};
    const { fake, source } = await serve(async (body) => {
      if (body.kind === "bad.kind") {
        await new Promise<void>((r) => (wake = r));
        return [400, { error: "invalid_event", field: "kind", code: "invalid_kind" }];
      }
      return body.kind === "vitnum.refused" ? [502, {}] : receipt()(body);
    });
    const sent = rejection(source.send(event("a", { kind: "bad.kind" })));
    await until(() => fake.posted.length === 1);
    await source.close();
    wake();
    await sent;
    await until(() => numbers(fake, "vitnum.refused").includes(1));
    assert.deepEqual(pairs(fake).slice(1), [
      ["vitnum.source_closed", 2],
      ["vitnum.refused", 1],
    ]);
  });

  it("throws when the server refuses it", async () => {
    const { source } = await serve(() => [422, { error: "nope" }]);
    const error = await rejection(source.close());
    assert.deepEqual([(error as RefusedError).status, (error as RefusedError).code], [422, "nope"]);
  });

  it("runs on async dispose", async () => {
    const { fake, source } = await serve();
    await source.send(event("a"));
    await source[Symbol.asyncDispose]();
    assert.deepEqual(pairs(fake).at(-1), ["vitnum.source_closed", 2]);
  });
});

describe("source printing", () => {
  it("never shows the key", async () => {
    const { source } = await serve((body) =>
      body.event_id === "a" ? [401, {}] : receipt(5)(body),
    );
    const error = await rejection(source.send(event("a")));
    await source.send(event("b"));
    const texts = [
      inspect(source, { showHidden: true, depth: null, getters: true }),
      JSON.stringify(source),
      String(source),
      inspect(error, { showHidden: true, depth: null }),
      JSON.stringify(error),
    ];
    for (const text of texts) assert.ok(!text.includes(KEY), text);
    assert.deepEqual(JSON.parse(JSON.stringify(source)), { id: source.id, aiSystem: SYSTEM });
    await source.close();
  });
});

describe("timers", () => {
  it("do not keep a Node process alive", async () => {
    const index = fileURLToPath(new URL("../src/index.js", import.meta.url));
    const script = `
      import { Client, Source } from ${JSON.stringify(index)};
      const fetch = async (_url, init) => {
        const body = JSON.parse(new TextDecoder().decode(init.body));
        if (body.kind === "bad.kind") return new Response('{"error":"invalid_event","field":"kind","code":"x"}', { status: 400 });
        if (body.kind === "vitnum.refused") return new Response("{}", { status: 502 });
        return new Response(JSON.stringify({ event_id: body.event_id, sequence_num: 1, event_hash: "ab".repeat(32), heartbeat_interval: 3600 }), { status: 201 });
      };
      const client = new Client({ url: "https://h.example", key: ${JSON.stringify(KEY)}, attempts: 1, fetch });
      const source = new Source({ client, aiSystem: "s" });
      await source.send({ eventId: "a", aiSystem: "s", kind: "model.call", occurredAt: new Date() });
      await source.send({ eventId: "b", aiSystem: "s", kind: "bad.kind", occurredAt: new Date() }).catch(() => {});
      await new Promise((r) => setTimeout(r, 50));
    `;
    const started = Date.now();
    await new Promise<void>((resolve, reject) =>
      execFile(
        process.execPath,
        ["--input-type=module", "-e", script],
        { timeout: 4000 },
        (error, _out, err) => (error ? reject(new Error(`${error.message} ${err}`)) : resolve()),
      ),
    );
    assert.ok(Date.now() - started < 4000);
  });
});

describe("receipts", () => {
  it("carry a valid heartbeat_interval or none", async () => {
    for (const [value, want] of [
      [60, 60],
      [null, null],
      [1, 1],
      [86400, 86400],
    ] as const) {
      const { client } = local(receipt(value));
      assert.equal((await client.send(event("a"))).heartbeatInterval, want);
    }
    const { client } = local(receipt());
    assert.ok(!("heartbeatInterval" in (await client.send(event("a")))));
  });

  it("with a bad heartbeat_interval are malformed", async () => {
    for (const value of [0, -1, 86401, 1.5, "60", true]) {
      const { client } = local(receipt(value as number));
      const error = await rejection(client.send(event("a")));
      assert.equal((error as UnavailableError).reason, "malformed_receipt", String(value));
    }
  });

  it("409 other than a reused event id is a refusal with its code", async () => {
    const { client } = local(() => [409, { error: "close_not_last" }]);
    const error = await rejection(client.send(event("a")));
    assert.ok(error instanceof RefusedError);
    assert.deepEqual([error.status, error.code], [409, "close_not_last"]);
  });
});
