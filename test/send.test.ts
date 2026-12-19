import assert from "node:assert/strict";
import { createServer } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import { inspect } from "node:util";
import {
  Client,
  type ClientOptions,
  type Event,
  EventIdConflictError,
  InvalidEventError,
  RefusedError,
  UnauthorizedError,
  UnavailableError,
  VitnumError,
} from "../src/index.js";
import { type Handler, KEY, RECEIPT, type Running, reply, start } from "./server.js";

const EVENT = {
  eventId: "claims-42-step-3",
  aiSystem: "claims-triage",
  kind: "model.call",
  occurredAt: { unixMicros: 1797689509123456n },
} satisfies Event;

const servers: Running[] = [];

async function serve(handler: Handler): Promise<Running> {
  const server = await start(handler);
  servers.push(server);
  return server;
}

function client(url: string, options: Partial<ClientOptions> = {}): Client {
  return new Client({ url, key: KEY, ...options });
}

function codes(error: unknown): string[] {
  const out: string[] = [];
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") out.push(code);
    if (e instanceof AggregateError) for (const inner of e.errors) out.push(...codes(inner));
  }
  return out;
}

async function failure(promise: Promise<unknown>): Promise<VitnumError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof VitnumError, String(error));
    return error;
  }
  assert.fail("expected an error");
}

after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

describe("request", () => {
  it("posts the event to /v1/events under the base path", async () => {
    const server = await serve((_req, res) =>
      reply(res, 201, { ...RECEIPT, stream: "main", content_mode: "hashed" }),
    );
    const receipt = await client(`${server.url}/base/`).send({
      ...EVENT,
      traceId: "t-1",
      parentEventId: "p-1",
      payloadHash: "cd".repeat(32),
    });
    assert.deepEqual(receipt, {
      eventId: "e-1",
      sequenceNum: 7,
      eventHash: "ab".repeat(32),
      stream: "main",
      contentMode: "hashed",
    });
    const [seen] = server.seen;
    assert.ok(seen);
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/base/v1/events");
    assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
    assert.equal(seen.headers["content-type"], "application/json");
    assert.equal(seen.headers["user-agent"], "vitnum-js/0.1.0");
    assert.deepEqual(JSON.parse(seen.body.toString()), {
      event_id: "claims-42-step-3",
      ai_system: "claims-triage",
      kind: "model.call",
      occurred_at: "2026-12-19T14:11:49.123456Z",
      trace_id: "t-1",
      parent_event_id: "p-1",
      payload_hash: "cd".repeat(32),
    });
  });

  it("leaves absent fields out and sends a payload as it is", async () => {
    const server = await serve((_req, res) => reply(res, 200, { ...RECEIPT, stream: 1 }));
    const payload = { b: [1, "x"], a: { nested: null } };
    const receipt = await client(server.url).send({
      ...EVENT,
      occurredAt: "2026-12-19T14:11:49Z",
      traceId: undefined,
      payload,
    });
    assert.deepEqual(receipt, { eventId: "e-1", sequenceNum: 7, eventHash: "ab".repeat(32) });
    assert.equal(
      server.seen[0]?.body.toString(),
      `{"event_id":"claims-42-step-3","ai_system":"claims-triage","kind":"model.call","occurred_at":"2026-12-19T14:11:49Z","payload":${JSON.stringify(payload)}}`,
    );
  });

  it("gives the same receipt for 201 and 200", async () => {
    const server = await serve((_req, res, n) => reply(res, n === 1 ? 201 : 200, RECEIPT));
    const c = client(server.url);
    assert.deepEqual(await c.send(EVENT), await c.send(EVENT));
  });

  it("cannot type both payload and payloadHash", () => {
    // @ts-expect-error payload and payloadHash are one choice
    const both: Event = { ...EVENT, payload: {}, payloadHash: "ab".repeat(32) };
    assert.ok(both);
  });

  it("refuses bad events before sending anything", async () => {
    const server = await serve((_req, res) => reply(res, 201, RECEIPT));
    const c = client(server.url);
    const bad: unknown[] = [
      null,
      "event",
      { ...EVENT, payload: { a: 1 }, payloadHash: "ab".repeat(32) },
      { ...EVENT, eventId: 1 },
      { ...EVENT, aiSystem: undefined },
      { ...EVENT, kind: null },
      { ...EVENT, occurredAt: 0 },
      { ...EVENT, traceId: 1 },
      { ...EVENT, parentEventId: null },
      { ...EVENT, payload: [1] },
      { ...EVENT, payload: null },
      { ...EVENT, payload: "x" },
      { ...EVENT, payloadHash: 1 },
      { ...EVENT, payload: { big: 1n } },
    ];
    for (const event of bad) await assert.rejects(c.send(event as Event), TypeError);
    assert.equal(server.seen.length, 0);
  });
});

describe("answers", () => {
  it("401 is UnauthorizedError", async () => {
    const server = await serve((_req, res) => reply(res, 401, { error: "unauthorized" }));
    const error = await failure(client(server.url).send(EVENT));
    assert.ok(error instanceof UnauthorizedError);
    assert.equal(error.kind, "unauthorized");
    assert.equal(server.seen.length, 1);
  });

  it("409 is EventIdConflictError", async () => {
    const server = await serve((_req, res) => reply(res, 409, { error: "event_id_conflict" }));
    const error = await failure(client(server.url).send(EVENT));
    assert.ok(error instanceof EventIdConflictError);
    assert.equal(error.kind, "event_id_conflict");
  });

  it("400 invalid_event is InvalidEventError", async () => {
    const server = await serve((_req, res) =>
      reply(res, 400, { error: "invalid_event", field: "occurred_at", code: "format" }),
    );
    const error = await failure(client(server.url).send(EVENT));
    assert.ok(error instanceof InvalidEventError);
    assert.deepEqual(
      [error.kind, error.field, error.code],
      ["invalid_event", "occurred_at", "format"],
    );
  });

  const refused: [number, unknown, string][] = [
    [400, { error: "invalid_event", field: 1, code: "format" }, "invalid_event"],
    [400, { error: "invalid_event", field: "kind" }, "invalid_event"],
    [400, { error: "bad_json" }, "bad_json"],
    [400, "not json", "unknown"],
    [400, [1], "unknown"],
    [400, { error: 5 }, "unknown"],
    [403, { error: "forbidden" }, "forbidden"],
    [404, undefined, "unknown"],
    [408, { error: "timeout" }, "timeout"],
    [413, { error: "too_large" }, "too_large"],
    [500, { error: "internal" }, "internal"],
    [418, null, "unknown"],
    [301, undefined, "unknown"],
    [302, undefined, "unknown"],
    [303, undefined, "unknown"],
    [304, undefined, "unknown"],
    [307, { error: "moved" }, "moved"],
    [308, undefined, "unknown"],
  ];
  for (const [status, body, code] of refused) {
    it(`${status} ${JSON.stringify(body) ?? "empty"} is RefusedError(${status}, ${code})`, async () => {
      const location = { location: "https://elsewhere.example/v1/events" };
      const server = await serve((_req, res) =>
        reply(res, status, body, status >= 300 && status < 400 ? location : {}),
      );
      const error = await failure(client(server.url).send(EVENT));
      assert.ok(error instanceof RefusedError);
      assert.deepEqual([error.kind, error.status, error.code], ["refused", status, code]);
      assert.equal(server.seen.length, 1);
    });
  }

  const malformed: unknown[] = [
    "not json",
    "",
    [RECEIPT],
    { ...RECEIPT, event_id: 1 },
    { ...RECEIPT, sequence_num: -1 },
    { ...RECEIPT, sequence_num: 1.5 },
    { ...RECEIPT, sequence_num: "7" },
    { ...RECEIPT, event_hash: null },
    { event_id: "e", event_hash: "h" },
  ];
  for (const [i, body] of malformed.entries()) {
    it(`200 with malformed body ${i} is UnavailableError(malformed_receipt) without retry`, async () => {
      const server = await serve((_req, res) => reply(res, 200, body));
      const error = await failure(client(server.url).send(EVENT));
      assert.ok(error instanceof UnavailableError);
      assert.deepEqual([error.kind, error.reason], ["unavailable", "malformed_receipt"]);
      assert.equal(server.seen.length, 1);
    });
  }
});

describe("retry-after", { concurrency: true }, () => {
  const retried: [number, string | undefined, number][] = [
    [503, "1", 1000],
    [503, "0", 0],
    [503, undefined, 1000],
    [503, "abc", 1000],
    [503, "-1", 1000],
    [429, "1", 1000],
    [429, "2 seconds", 2000],
    [429, "0", 0],
  ];
  for (const [status, value, wait] of retried) {
    it(`${status} with retry-after ${value} retries after ${wait} ms + jitter`, async () => {
      const server = await serve((_req, res, n) =>
        n === 1
          ? reply(res, status, undefined, value === undefined ? {} : { "retry-after": value })
          : reply(res, 201, RECEIPT),
      );
      const t0 = performance.now();
      assert.deepEqual((await client(server.url).send(EVENT)).sequenceNum, 7);
      const took = performance.now() - t0;
      assert.equal(server.seen.length, 2);
      assert.ok(took >= wait, `${took}`);
      assert.ok(took < wait + 1000, `${took}`);
    });
  }

  for (const [status, value] of [
    [503, "3"],
    [429, "3"],
    [503, "99999999999999999999"],
  ] as const) {
    it(`${status} with retry-after ${value} is UnavailableError at once`, async () => {
      const server = await serve((_req, res) =>
        reply(res, status, undefined, { "retry-after": value }),
      );
      const t0 = performance.now();
      const error = await failure(client(server.url).send(EVENT));
      assert.ok(error instanceof UnavailableError);
      assert.equal(error.reason, `status_${status}`);
      assert.equal(server.seen.length, 1);
      assert.ok(performance.now() - t0 < 1000);
    });
  }
});

describe("retries", () => {
  for (const status of [502, 504]) {
    it(`${status} is retried after 250 ms + jitter`, async () => {
      const server = await serve((_req, res, n) =>
        n === 1 ? reply(res, status) : reply(res, 201, RECEIPT),
      );
      const t0 = performance.now();
      await client(server.url).send(EVENT);
      assert.ok(performance.now() - t0 >= 250);
      assert.equal(server.seen.length, 2);
    });
  }

  it("sends the same bytes on every attempt and honours attempts", async () => {
    const server = await serve((_req, res) => reply(res, 502));
    const error = await failure(
      client(server.url, { attempts: 3 }).send({ ...EVENT, payload: { a: "å" } }),
    );
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "status_502");
    assert.equal(server.seen.length, 3);
    const [first, ...rest] = server.seen.map((s) => s.body);
    for (const body of rest) assert.deepEqual(body, first);
  });

  it("does not retry with attempts 1", async () => {
    const server = await serve((_req, res) => reply(res, 503, undefined, { "retry-after": "0" }));
    await failure(client(server.url, { attempts: 1 }).send(EVENT));
    assert.equal(server.seen.length, 1);
  });

  it("stops at the deadline", async () => {
    const server = await serve((_req, res) => reply(res, 503, undefined, { "retry-after": "1" }));
    const t0 = performance.now();
    const error = await failure(client(server.url, { attempts: 10, deadline: 1500 }).send(EVENT));
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "status_503");
    assert.equal(server.seen.length, 2);
    assert.ok(performance.now() - t0 < 1500);
  });

  it("gives an attempt only the time left before the deadline", async () => {
    const server = await serve(() => {});
    const t0 = performance.now();
    const error = await failure(client(server.url, { timeout: 5000, deadline: 300 }).send(EVENT));
    const took = performance.now() - t0;
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "timeout");
    assert.equal(server.seen.length, 1);
    assert.ok(took >= 290 && took < 1000, `${took}`);
  });

  it("times out each attempt and retries", async () => {
    const server = await serve(() => {});
    const error = await failure(client(server.url, { timeout: 150, attempts: 2 }).send(EVENT));
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "timeout");
    assert.equal(server.seen.length, 2);
  });

  it("retries a lost connection", async () => {
    const server = await serve((_req, res, n) =>
      n === 1 ? res.socket?.destroy() : reply(res, 201, RECEIPT),
    );
    assert.equal((await client(server.url).send(EVENT)).eventId, "e-1");
    assert.equal(server.seen.length, 2);
  });

  it("retries a refused connection", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });
    const t0 = performance.now();
    const error = await failure(client(`http://127.0.0.1:${port}`, { attempts: 2 }).send(EVENT));
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "connection");
    assert.ok(codes(error).includes("ECONNREFUSED"), codes(error).join());
    assert.ok(performance.now() - t0 >= 250);
  });
});

describe("caller signal", () => {
  it("an aborted signal sends nothing", async () => {
    const server = await serve((_req, res) => reply(res, 201, RECEIPT));
    const reason = new Error("stop");
    const error = await failure(
      client(server.url).send(EVENT, { signal: AbortSignal.abort(reason) }),
    );
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "connection");
    assert.equal(error.cause, reason);
    assert.equal(server.seen.length, 0);
  });

  it("an abort during an attempt stops at once without retrying", async () => {
    const server = await serve(() => {});
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const t0 = performance.now();
    const error = await failure(
      client(server.url, { timeout: 5000 }).send(EVENT, { signal: controller.signal }),
    );
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "connection");
    assert.equal((error.cause as Error).name, "AbortError");
    assert.equal(server.seen.length, 1);
    assert.ok(performance.now() - t0 < 1000);
  });

  it("an abort during the wait before a retry stops at once", async () => {
    const server = await serve((_req, res) => reply(res, 503, undefined, { "retry-after": "1" }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const t0 = performance.now();
    const error = await failure(client(server.url).send(EVENT, { signal: controller.signal }));
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "connection");
    assert.equal(server.seen.length, 1);
    assert.ok(performance.now() - t0 < 900);
  });

  it("a signal that is never aborted changes nothing", async () => {
    const server = await serve((_req, res, n) =>
      n === 1 ? reply(res, 502) : reply(res, 201, RECEIPT),
    );
    const receipt = await client(server.url).send(EVENT, { signal: new AbortController().signal });
    assert.equal(receipt.eventId, "e-1");
    assert.equal(server.seen.length, 2);
  });
});

describe("redirects", () => {
  it("a 307 to another host is not followed", async () => {
    const other = await serve((_req, res) => reply(res, 201, RECEIPT));
    const server = await serve((_req, res) =>
      reply(res, 307, undefined, { location: `${other.url}/v1/events` }),
    );
    const error = await failure(client(server.url).send(EVENT));
    assert.ok(error instanceof RefusedError);
    assert.deepEqual([error.status, error.code], [307, "unknown"]);
    assert.equal(server.seen.length, 1);
    assert.equal(other.seen.length, 0);
  });

  it("an opaque redirect is RefusedError(0)", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls++;
      return { type: "opaqueredirect", status: 0, headers: new Headers(), text: async () => "" };
    }) as unknown as typeof globalThis.fetch;
    const error = await failure(client("https://h.example", { fetch }).send(EVENT));
    assert.ok(error instanceof RefusedError);
    assert.deepEqual([error.status, error.code], [0, "unknown"]);
    assert.equal(calls, 1);
  });
});

describe("transport failures", () => {
  const coded = (code: string, message = "x") => Object.assign(new Error(message), { code });
  const failed = (cause: unknown) => new TypeError("fetch failed", { cause });
  const cases: [string, unknown, string, number][] = [
    ["DNS failure", failed(coded("ENOTFOUND")), "connection", 2],
    ["reset", failed(coded("ECONNRESET")), "connection", 2],
    ["own code", coded("EPIPE"), "connection", 2],
    [
      "a code beats a TLS-looking message",
      failed(coded("ECONNRESET", "tls socket")),
      "connection",
      2,
    ],
    ["another abort", new DOMException("aborted", "AbortError"), "connection", 2],
    ["no code", new TypeError("connection closed before message completed"), "connection", 2],
    ["not an Error", "boom", "connection", 2],
    ["timeout signal", new DOMException("timed out", "TimeoutError"), "timeout", 2],
    ["TLS handshake timeout", coded("ERR_TLS_HANDSHAKE_TIMEOUT"), "timeout", 2],
    ["connect timeout", failed(coded("UND_ERR_CONNECT_TIMEOUT")), "timeout", 2],
    ["ETIMEDOUT", failed(failed(coded("ETIMEDOUT"))), "timeout", 2],
    ["expired certificate", failed(coded("CERT_HAS_EXPIRED")), "tls", 1],
    [
      "unknown issuer without a code",
      failed(new Error("invalid peer certificate: UnknownIssuer")),
      "tls",
      1,
    ],
    ["TLS message without a code", new TypeError("tls handshake eof"), "tls", 1],
    ["invalid URL", failed(coded("ERR_INVALID_URL")), "config", 1],
    ["invalid argument", failed(coded("UND_ERR_INVALID_ARG")), "config", 1],
    ["unusable proxy", coded("ERR_PROXY_INVALID_CONFIG"), "config", 1],
  ];
  for (const [name, thrown, reason, calls] of cases) {
    it(`${name} gives ${reason} after ${calls} call(s)`, async () => {
      let n = 0;
      const fetch = (async () => {
        n++;
        throw thrown;
      }) as unknown as typeof globalThis.fetch;
      const error = await failure(client("https://h.example", { fetch, attempts: 2 }).send(EVENT));
      assert.ok(error instanceof UnavailableError);
      assert.equal(error.reason, reason);
      assert.equal(error.cause, thrown);
      assert.equal(n, calls);
    });
  }
});

describe("env key", () => {
  afterEach(() => {
    delete process.env.VITNUM_KEY;
  });

  it("is read again for every send", async () => {
    const server = await serve((_req, res) => reply(res, 201, RECEIPT));
    process.env.VITNUM_KEY = KEY;
    const c = new Client({ url: server.url });
    await c.send(EVENT);
    process.env.VITNUM_KEY = `${KEY}_rotated`;
    await c.send(EVENT);
    assert.deepEqual(
      server.seen.map((s) => s.headers.authorization),
      [`Bearer ${KEY}`, `Bearer ${KEY}_rotated`],
    );
  });

  it("removed or invalid before a send gives key_unavailable and sends nothing", async () => {
    const server = await serve((_req, res) => reply(res, 201, RECEIPT));
    process.env.VITNUM_KEY = KEY;
    const c = new Client({ url: server.url });
    delete process.env.VITNUM_KEY;
    let error = await failure(c.send(EVENT));
    assert.ok(error instanceof UnavailableError);
    assert.equal(error.reason, "key_unavailable");
    process.env.VITNUM_KEY = "vtn_ä";
    error = await failure(c.send(EVENT));
    assert.equal((error as UnavailableError).reason, "key_unavailable");
    assert.equal(server.seen.length, 0);
  });
});

describe("printing", () => {
  it("errors never show the key", async () => {
    const errors: unknown[] = [];
    for (const [status, body] of [
      [401, {}],
      [409, {}],
      [400, { error: "invalid_event", field: "f", code: "c" }],
      [403, { error: "forbidden" }],
      [503, {}],
      [200, {}],
    ] as const) {
      const server = await serve((_req, res) => reply(res, status, body, { "retry-after": "9" }));
      errors.push(await failure(client(server.url).send(EVENT)));
    }
    const fetch = (async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("x"), { code: "ECONNRESET" }),
      });
    }) as unknown as typeof globalThis.fetch;
    errors.push(await failure(client("https://h.example", { fetch, attempts: 1 }).send(EVENT)));
    process.env.VITNUM_KEY = KEY;
    const c = new Client({ url: "https://h.example" });
    delete process.env.VITNUM_KEY;
    errors.push(await failure(c.send(EVENT)));
    for (const error of errors) {
      for (const text of [
        inspect(error, { showHidden: true, depth: null }),
        String(error),
        JSON.stringify(error),
        (error as Error).stack ?? "",
      ]) {
        assert.ok(!text.includes(KEY), text);
      }
    }
  });
});

describe("concurrency", () => {
  let server: Running;
  before(async () => {
    server = await serve((req, res) =>
      reply(res, 201, { ...RECEIPT, event_id: JSON.parse(req.body.toString()).event_id }),
    );
  });

  it("one client serves many sends at once", async () => {
    const c = client(server.url);
    const ids = Array.from({ length: 20 }, (_, i) => `e-${i}`);
    const receipts = await Promise.all(ids.map((eventId) => c.send({ ...EVENT, eventId })));
    assert.deepEqual(
      receipts.map((r) => r.eventId),
      ids,
    );
  });
});
