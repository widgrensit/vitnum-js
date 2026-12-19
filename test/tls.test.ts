import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Agent, fetch as undiciFetch } from "undici";
import { Client, type Event, type Fetch, UnavailableError } from "../src/index.js";
import { KEY, type Pki, pki, RECEIPT, type Running, reply, start } from "./server.js";

const EVENT = { eventId: "e-1", aiSystem: "s", kind: "k", occurredAt: new Date(0) } satisfies Event;

// The global fetch keeps the whole cause; an injected one keeps a tag with the code.
const code = (error: Error) => {
  const cause = error.cause as { code?: unknown; cause?: { code?: unknown } };
  return String(cause.code ?? cause.cause?.code);
};

// How a user trusts a private CA: undici's fetch with its own Agent.
function trusting(ca: string): Fetch {
  const dispatcher = new Agent({ connect: { ca } });
  return (url, init) => undiciFetch(url, { ...init, dispatcher });
}

describe("tls", () => {
  let pkis: Pki;
  const servers: Partial<Record<keyof Pki["certs"], Running>> = {};
  const server = (name: keyof Pki["certs"]) => servers[name] as Running;

  before(async () => {
    pkis = pki();
    for (const name of ["server", "other", "eku", "chained"] as const) {
      servers[name] = await start((_req, res) => reply(res, 201, RECEIPT), pkis.certs[name]);
    }
  });

  after(async () => {
    await Promise.all(Object.values(servers).map((s) => s.close()));
  });

  it("accepts a server whose CA is given", async () => {
    const client = new Client({ url: server("server").url, key: KEY, fetch: trusting(pkis.ca) });
    assert.equal((await client.send(EVENT)).eventId, "e-1");
    assert.equal(server("server").seen.length, 1);
  });

  it("refuses it with the system store, at once", async () => {
    const good = server("server");
    const before = good.connections;
    const seen = good.seen.length;
    const t0 = performance.now();
    const client = new Client({ url: good.url, key: KEY, attempts: 3 });
    const error = await client.send(EVENT).catch((e: unknown) => e);
    assert.ok(error instanceof UnavailableError, String(error));
    assert.equal(error.reason, "tls");
    assert.match(code(error), /CERT|SIGNATURE|ISSUER/);
    assert.equal(good.connections - before, 1);
    assert.equal(good.seen.length, seen);
    assert.ok(performance.now() - t0 < 250);
  });

  for (const [name, expected] of [
    ["other", /^ERR_TLS_CERT_ALTNAME_INVALID$/],
    ["eku", /^INVALID_PURPOSE$/],
    // OpenSSL reports a non-CA intermediate as INVALID_CA or INVALID_PURPOSE.
    ["chained", /^INVALID_(CA|PURPOSE)$/],
  ] as const) {
    it(`refuses ${name} (${expected}) at once`, async () => {
      const s = server(name);
      const client = new Client({ url: s.url, key: KEY, attempts: 3, fetch: trusting(pkis.ca) });
      const error = await client.send(EVENT).catch((e: unknown) => e);
      assert.ok(error instanceof UnavailableError, String(error));
      assert.equal(error.reason, "tls");
      assert.match(code(error), expected);
      assert.equal(s.connections, 1);
      assert.equal(s.seen.length, 0);
    });
  }
});
