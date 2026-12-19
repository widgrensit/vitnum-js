# vitnum

TypeScript client for [Vitnum](https://vitnum.eu)'s evidence API: send AI
events and keep the receipts. No runtime dependencies; it uses `fetch` and Web
Crypto, so it runs on Node 20.3+, Deno, Bun and edge runtimes.

Pre-release. The API follows the Vitnum server and may change before 1.0.

## Install

```sh
npm install vitnum
```

## Send an event

```ts
import { Client, newEventId } from "vitnum";

const client = new Client({ url: "https://vitnum.example.eu" }); // key from VITNUM_KEY
const receipt = await client.send({
  eventId: newEventId(),
  aiSystem: "claims-triage",
  kind: "model.call",
  occurredAt: new Date(),
});
// { eventId, sequenceNum, eventHash, stream?, contentMode? }
```

The key is read from `VITNUM_KEY` (or the variable named by `keyEnv`) for
every send, so it can be rotated and is not kept in the client. Where there is
no `process.env`, pass `key: "vtn_..."`. Other options: `timeout` (5000 ms per
attempt), `attempts` (3), `deadline` (10000 ms for the whole send) and
`fetch`.

`occurredAt` takes a `Date` (written with microseconds as `000`), an RFC 3339
string, or `{ unixMicros }` as a `bigint` or a number.

A failed send throws a `VitnumError` with a `kind`: `UnauthorizedError`,
`EventIdConflictError`, `InvalidEventError` (`field`, `code`), `RefusedError`
(`status`, `code`) or `UnavailableError`. Its `reason` is one of `status_429`,
`status_502`, `status_503`, `status_504`, `timeout`, `connection`, `tls`,
`config`, `malformed_receipt` or `key_unavailable`, and the underlying error,
if any, is its `cause`. A bad event or option is a `TypeError`.

`send(event, { signal })` takes an `AbortSignal`; aborting it stops the send
with `UnavailableError("connection")` and the abort as `cause`.

## Content as a commitment

An event holds at most one of `payload` (an object, sent as it is) and
`payloadHash`; the `Event` type does not allow both. With neither, only the fact that the event happened is
recorded. To keep content to yourself but provable, send its HMAC:

```ts
import { commitmentOf } from "vitnum";

const payloadHash = await commitmentOf(commitmentKey, { prompt, answer });
```

`commitmentKey` is a `Uint8Array` of at least 32 bytes that you keep.
`commitmentOf` hashes `canonical(value)`, RFC 8785 JSON, so every Vitnum
client gives the same hash for the same data. `canonical` takes plain JSON
data only: it refuses NaN, Infinity, BigInts beyond 2^53 - 1, lone
surrogates, Maps, Dates and class instances, and leaves out object members
that are `undefined`. `commitment(key, bytes)` hashes bytes you already have.

## Retries, redirects and TLS

Busy answers (429 and 503 asking for at most 2 s), 502, 504, timeouts and lost
connections are retried with the same body, so an event is never recorded
twice, until `attempts` or `deadline` runs out. Redirects are not followed,
the URL must be `https` except on loopback, and the system CA store is used.

Node's global `fetch` takes no CA option. For a server with a private CA
either set `NODE_EXTRA_CA_CERTS`, or pass a `fetch` that trusts it, for
example with undici:

```ts
import { Agent, fetch } from "undici";

const dispatcher = new Agent({ connect: { ca: privateCaPem } });
const client = new Client({
  url: "https://vitnum.internal",
  fetch: (url, init) => fetch(url, { ...init, dispatcher }),
});
```

Proxies are whatever the runtime's `fetch` does. Node uses none unless
`NODE_USE_ENV_PROXY=1` is set on a version that supports it, or the `fetch`
you pass uses undici's `ProxyAgent` as the dispatcher.

## Personal data

Never put personal data in `eventId`, `kind`, `traceId` or `parentEventId`:
they are hashed into the chain in the clear.

## Licence

MIT. The Vitnum server is a separate product with its own licence.
