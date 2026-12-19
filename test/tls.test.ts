import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Agent, fetch as undiciFetch } from "undici";
import { Client, type Event, type Fetch, UnavailableError } from "../src/index.js";
import { KEY, type Pki, pki, RECEIPT, type Running, reply, start } from "./server.js";

const EVENT = { eventId: "e-1", aiSystem: "s", kind: "k", occurredAt: new Date(0) } satisfies Event;

const code = (error: Error) => String((error.cause as { cause?: { code?: unknown } }).cause?.code);

// How a user trusts a private CA: undici's fetch with its own Agent.
function trusting(ca: string): Fetch {
  const dispatcher = new Agent({ connect: { ca } });
  return (url, init) => undiciFetch(url, { ...init, dispatcher });
}

describe("tls", () => {
  let certs: Pki;
  let good: Running;
  let wrongName: Running;

  before(async () => {
    certs = pki();
    good = await start((_req, res) => reply(res, 201, RECEIPT), {
      key: certs.key,
      cert: certs.cert,
    });
    wrongName = await start((_req, res) => reply(res, 201, RECEIPT), {
      key: certs.otherKey,
      cert: certs.otherCert,
    });
  });

  after(async () => {
    await Promise.all([good.close(), wrongName.close()]);
  });

  it("accepts a server whose CA is given", async () => {
    const client = new Client({ url: good.url, key: KEY, fetch: trusting(certs.ca) });
    assert.equal((await client.send(EVENT)).eventId, "e-1");
    assert.equal(good.seen.length, 1);
  });

  it("refuses it with the system store, at once", async () => {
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

  it("refuses a hostname mismatch, at once", async () => {
    const client = new Client({
      url: wrongName.url,
      key: KEY,
      attempts: 3,
      fetch: trusting(certs.ca),
    });
    const error = await client.send(EVENT).catch((e: unknown) => e);
    assert.ok(error instanceof UnavailableError, String(error));
    assert.equal(error.reason, "tls");
    assert.equal(code(error), "ERR_TLS_CERT_ALTNAME_INVALID");
    assert.equal(wrongName.connections, 1);
    assert.equal(wrongName.seen.length, 0);
  });
});
