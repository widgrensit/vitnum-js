# vitnum

TypeScript client for [Vitnum](https://vitnum.eu)'s evidence API: send AI
events and keep the receipts. No runtime dependencies: it uses `fetch` and Web
Crypto. ESM only. Tested on Node 20 and later; it is meant to work on Deno, Bun
and edge runtimes too. The type declarations need TypeScript 5.7 or later.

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
// { eventId, sequenceNum, eventHash, stream?, contentMode?, heartbeatInterval? }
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
`config`, `malformed_receipt`, `key_unavailable` or `source_closed`, and the
underlying error, if any, is its `cause`. A 409 for anything but a reused
`eventId` is a `RefusedError` with its code, such as `source_closed`. A bad
event or option is a `TypeError`, and so is a kind starting with `vitnum.`,
which is kept for sources.

`send(event, { signal })` takes an `AbortSignal`; aborting it stops the send
with `UnavailableError("connection")` and the abort as `cause`.

## Numbered sources

To let the server tell an event that was lost from one that never happened,
send through a `Source`: one sending process for one AI system.

```ts
import { Client, Source } from "vitnum";

const source = new Source({ client, aiSystem: "claims-triage" });
await source.send(event);
await source.close();
```

- It makes a random `id` and gives each event the next number once the
  event is known to be well formed. An event sent again with the same
  `eventId` after an `UnavailableError` keeps its number; at most 10,000
  numbers are kept for a retry.
- A number the server refused the event for (any 4xx but
  `source_seq_conflict`) is sent as `vitnum.refused`, so the chain shows a
  refusal there and not a gap.
- Receipts carry the AI system's `heartbeatInterval`. While it is set, the
  source sends `vitnum.heartbeat` whenever it has numbered nothing for that
  many seconds. A heartbeat that does not arrive is sent again with the same
  number and body, every 5 s and at the next interval, and no new number is
  taken for another while it waits. At most 64 are in flight and 1,000 wait.
  The timers do not keep a Node process alive.
- `close()` sends what is still waiting, while the client's `deadline`
  allows, then `vitnum.source_closed` last. `await using source = new
  Source(...)` closes it too. A closed source throws
  `UnavailableError("source_closed")`. A process that stops without closing
  shows as silent on the server.

## Content as a commitment

An event holds at most one of `payload` (an object, sent as it is) and
`payloadHash`; the `Event` type does not allow both. With neither, only the
fact that the event happened is recorded. To keep content to yourself but provable, send its HMAC:

```ts
import { commitmentOf } from "vitnum";

const payloadHash = await commitmentOf(commitmentKey, { prompt, answer });
```

`commitmentKey` is a `Uint8Array` of at least 32 bytes that you keep.
`commitmentOf` hashes `canonical(value)`, RFC 8785 JSON, so every Vitnum
client gives the same hash for the same data. `canonical` takes plain JSON
data only: it refuses NaN, Infinity, BigInts beyond 2^53 - 1, lone
surrogates, Maps, Dates, class instances and nesting deeper than 1000, and
leaves out object members that are `undefined`. `commitment(key, bytes)` hashes bytes you already have.

## Retries, redirects and TLS

Busy answers (429 and 503 asking for at most 2 s), 502, 504, timeouts and lost
connections are retried with the same body, so an event is never recorded
twice, until `attempts` or `deadline` runs out. Redirects are not followed,
the URL must be `https` except on loopback, the system CA store is used, and
at most 64 KiB of an answer is read.

Node's global `fetch` takes no CA option. For a server with a private CA
either set `NODE_EXTRA_CA_CERTS` (which adds to the system store), or pass a
`fetch` that trusts it, for example with undici:

```ts
import { Agent, fetch } from "undici";
import { Client } from "vitnum";

const dispatcher = new Agent({ connect: { ca: privateCaPem } });
const client = new Client({
  url: "https://vitnum.internal",
  fetch: (url, init) => fetch(url, { ...init, dispatcher }),
});
```

A `fetch` you pass must resolve for every HTTP status (wrappers such as ky
throw on 4xx and 5xx by default), honour `redirect: "manual"` and `signal`,
and never put the request, its headers or the key on the errors it throws.
Of an error from a `fetch` you pass, the client keeps only its name and
error code as `cause`, and it refuses an answer the `fetch` reached by a
redirect.

Proxies are whatever the runtime's `fetch` does. Node uses none unless
`NODE_USE_ENV_PROXY=1` (or `--use-env-proxy`) is set on a version that
supports it, or the `fetch` you pass uses undici's `ProxyAgent`. With the
global `fetch` a send fails with `UnavailableError("config")`, before
anything is sent, when it would go to a plain `http` URL through such a proxy
(unless `NO_PROXY` names the host) or when `NODE_TLS_REJECT_UNAUTHORIZED=0`
turns certificate checks off. A port that `fetch` blocks fails the same way
with any `fetch`.

## Personal data

Never put personal data in `eventId`, `kind`, `traceId` or `parentEventId`:
they are hashed into the chain in the clear.

## Licence

MIT. The Vitnum server is a separate product with its own licence.
