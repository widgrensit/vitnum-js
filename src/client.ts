import { jitter } from "./crypto.js";
import {
  EventIdConflictError,
  InvalidEventError,
  RefusedError,
  UnauthorizedError,
  UnavailableError,
} from "./errors.js";
import { VERSION } from "./version.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_WAIT = 2000;
const encoder = new TextEncoder();

/** A point in time: a `Date`, an RFC 3339 string sent as it is, or microseconds since the epoch. */
export type Instant = Date | string | { unixMicros: bigint | number };

export interface Event {
  /** Stable across retries, so the server never records the event twice. No personal data. */
  eventId: string;
  aiSystem: string;
  /** For example `model.call` or `tool.call`. No personal data. */
  kind: string;
  occurredAt: Instant;
  traceId?: string | undefined;
  parentEventId?: string | undefined;
  /** Sent as it is. At most one of `payload` and `payloadHash`. */
  payload?: Record<string, unknown> | undefined;
  /** 64 lowercase hex digits, for example from `commitmentOf`. */
  payloadHash?: string | undefined;
}

export interface Receipt {
  eventId: string;
  sequenceNum: number;
  eventHash: string;
  stream?: string;
  contentMode?: string;
}

export interface ClientOptions {
  /** `https`, or `http` for a loopback host. A base path is kept. */
  url: string;
  /** The `vtn_` key itself. Without it the key is read from `keyEnv` for every send. */
  key?: string | undefined;
  /** Environment variable holding the key, `VITNUM_KEY` by default. */
  keyEnv?: string | undefined;
  /** Milliseconds for one attempt, 5000 by default. */
  timeout?: number | undefined;
  /** 3 by default. */
  attempts?: number | undefined;
  /** Milliseconds for the whole send, waits included, 10000 by default. */
  deadline?: number | undefined;
  /** A `fetch` to use instead of the global one, for example one trusting a private CA. */
  fetch?: Fetch | undefined;
}

/** The part of `fetch` the client uses; the global `fetch` and undici's both fit. */
export type Fetch = (url: string, init: FetchInit) => Promise<FetchResponse>;

export interface FetchInit {
  method: "POST";
  headers: Record<string, string>;
  body: Uint8Array<ArrayBuffer>;
  redirect: "manual";
  signal: AbortSignal;
}

export interface FetchResponse {
  status: number;
  type?: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

type Outcome =
  | { retry: false; receipt: Receipt }
  | { retry: true; reason: string; wait: number; cause?: unknown };

export class Client {
  readonly url: string;
  readonly keyEnv: string | undefined;
  readonly timeout: number;
  readonly attempts: number;
  readonly deadline: number;
  readonly #key: string | undefined;
  readonly #fetch: Fetch;

  constructor(options: ClientOptions) {
    if (typeof options !== "object" || options === null) {
      throw new TypeError("vitnum: options must be an object");
    }
    this.url = base(options.url);
    if (options.key !== undefined) {
      if (options.keyEnv !== undefined) throw new TypeError("vitnum: give key or keyEnv, not both");
      if (!valid(options.key)) throw new TypeError("vitnum: key is not a valid vtn_ key");
      this.#key = options.key;
      this.keyEnv = undefined;
    } else {
      const name = options.keyEnv ?? "VITNUM_KEY";
      if (typeof name !== "string" || name === "") {
        throw new TypeError("vitnum: keyEnv must be a non-empty string");
      }
      if (!valid(env(name))) {
        throw new TypeError(`vitnum: environment variable ${name} does not hold a valid vtn_ key`);
      }
      this.keyEnv = name;
    }
    this.timeout = positive("timeout", options.timeout, 5000);
    this.attempts = positive("attempts", options.attempts, 3);
    this.deadline = positive("deadline", options.deadline, 10000);
    const custom = options.fetch;
    if (custom !== undefined && typeof custom !== "function") {
      throw new TypeError("vitnum: fetch must be a function");
    }
    if (custom === undefined && typeof globalThis.fetch !== "function") {
      throw new TypeError("vitnum: no global fetch; pass one as the fetch option");
    }
    this.#fetch = custom ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Send one event and return its receipt; a retry of a stored event gets the
   * same receipt. Busy answers, 502, 504 and network failures are retried with
   * the same body until `attempts` or `deadline` runs out.
   */
  async send(event: Event): Promise<Receipt> {
    const body = encoder.encode(JSON.stringify(wire(event)));
    const key = this.#key ?? env(this.keyEnv as string);
    if (!valid(key)) throw new UnavailableError("key_unavailable");
    const headers = {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "user-agent": `vitnum-js/${VERSION}`,
    };
    const until = performance.now() + this.deadline;
    const attempt = () =>
      this.#attempt(headers, body, Math.max(1, Math.min(this.timeout, until - performance.now())));
    let outcome = await attempt();
    for (let n = 1; outcome.retry; n++) {
      if (n >= this.attempts || performance.now() + outcome.wait >= until) {
        throw new UnavailableError(outcome.reason, { cause: outcome.cause });
      }
      await sleep(outcome.wait);
      outcome = await attempt();
    }
    return outcome.receipt;
  }

  toJSON(): object {
    return {
      url: this.url,
      keyEnv: this.keyEnv,
      timeout: this.timeout,
      attempts: this.attempts,
      deadline: this.deadline,
    };
  }

  async #attempt(
    headers: Record<string, string>,
    body: Uint8Array<ArrayBuffer>,
    ms: number,
  ): Promise<Outcome> {
    let response: FetchResponse;
    let text: string;
    try {
      response = await this.#fetch(`${this.url}/v1/events`, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(Math.ceil(ms)),
      });
      text = await response.text();
    } catch (error) {
      const reason = failure(error);
      if (lasting(error, reason)) throw new UnavailableError(reason, { cause: error });
      return { retry: true, reason, wait: 250 + jitter(), cause: error };
    }
    return answer(response, text);
  }
}

function answer(response: FetchResponse, text: string): Outcome {
  const status = response.status;
  // Browsers hide a redirect behind an opaque response with status 0.
  if (response.type === "opaqueredirect") throw new RefusedError(0, "unknown");
  if (status === 200 || status === 201) return { retry: false, receipt: receipt(decoded(text)) };
  if (status === 401) throw new UnauthorizedError();
  if (status === 409) throw new EventIdConflictError();
  if (status === 400) {
    const body = decoded(text);
    if (
      body.error === "invalid_event" &&
      typeof body.field === "string" &&
      typeof body.code === "string"
    ) {
      throw new InvalidEventError(body.field, body.code);
    }
    throw new RefusedError(400, code(body));
  }
  if (status === 429 || status === 503) {
    const wait = retryAfter(response.headers.get("retry-after"));
    if (wait > MAX_WAIT) throw new UnavailableError(`status_${status}`);
    return { retry: true, reason: `status_${status}`, wait: wait + jitter() };
  }
  if (status === 502 || status === 504) {
    return { retry: true, reason: `status_${status}`, wait: 250 + jitter() };
  }
  throw new RefusedError(status, code(decoded(text)));
}

function receipt(body: Record<string, unknown>): Receipt {
  const { event_id, sequence_num, event_hash, stream, content_mode } = body;
  if (
    typeof event_id !== "string" ||
    !Number.isSafeInteger(sequence_num) ||
    (sequence_num as number) < 0 ||
    typeof event_hash !== "string"
  ) {
    throw new UnavailableError("malformed_receipt");
  }
  const out: Receipt = {
    eventId: event_id,
    sequenceNum: sequence_num as number,
    eventHash: event_hash,
  };
  if (typeof stream === "string") out.stream = stream;
  if (typeof content_mode === "string") out.contentMode = content_mode;
  return out;
}

function decoded(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {}
  return {};
}

function code(body: Record<string, unknown>): string {
  return typeof body.error === "string" ? body.error : "unknown";
}

/** Milliseconds asked for by a retry-after header: its leading integer as seconds, else 1 s. */
export function retryAfter(value: string | null): number {
  const match = value === null ? null : /^\+?(\d+)/.exec(value);
  return match ? Number(match[1]) * 1000 : 1000;
}

function failure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    const cause = error.cause as { code?: unknown } | undefined;
    if (typeof cause?.code === "string") return cause.code;
    const own = (error as { code?: unknown }).code;
    if (typeof own === "string") return own;
  }
  return "transport";
}

const TLS = /CERT|SSL|TLS|SIGNATURE|ISSUER|SELF_SIGNED|HANDSHAKE/i;

// Certificate and TLS failures cannot be fixed by retrying. Runtimes that give
// no error code (Deno, Bun) are judged by their messages.
function lasting(error: unknown, reason: string): boolean {
  if (reason !== "transport") return TLS.test(reason) && !/TIMEOUT/i.test(reason);
  const messages = [];
  for (let e: unknown = error; e instanceof Error && messages.length < 4; e = e.cause) {
    messages.push(e.message);
  }
  return messages.some((m) => /certificate|\btls\b|\bssl\b/i.test(m));
}

function wire(event: Event): Record<string, unknown> {
  if (typeof event !== "object" || event === null)
    throw new TypeError("vitnum: event must be an object");
  const out: Record<string, unknown> = {
    event_id: required(event.eventId, "eventId"),
    ai_system: required(event.aiSystem, "aiSystem"),
    kind: required(event.kind, "kind"),
    occurred_at: rfc3339(event.occurredAt),
  };
  optional(out, "trace_id", event.traceId, "traceId");
  optional(out, "parent_event_id", event.parentEventId, "parentEventId");
  const { payload, payloadHash } = event;
  if (payload !== undefined && payloadHash !== undefined) {
    throw new TypeError("vitnum: give payload or payloadHash, not both");
  }
  if (payload !== undefined) {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new TypeError("vitnum: payload must be an object");
    }
    out.payload = payload;
  }
  optional(out, "payload_hash", payloadHash, "payloadHash");
  return out;
}

function required(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`vitnum: ${name} must be a string`);
  return value;
}

function optional(out: Record<string, unknown>, field: string, value: unknown, name: string): void {
  if (value !== undefined) out[field] = required(value, name);
}

/** UTC with exactly 6 fractional digits and `Z`. A string is returned as it is. */
export function rfc3339(at: Instant): string {
  if (typeof at === "string") return at;
  let micros: bigint;
  if (at instanceof Date) {
    const ms = at.getTime();
    if (Number.isNaN(ms)) throw new TypeError("vitnum: occurredAt is an invalid Date");
    micros = BigInt(ms) * 1000n;
  } else if (typeof at === "object" && at !== null && typeof at.unixMicros === "bigint") {
    micros = at.unixMicros;
  } else if (typeof at === "object" && at !== null && Number.isSafeInteger(at.unixMicros)) {
    micros = BigInt(at.unixMicros);
  } else {
    throw new TypeError("vitnum: occurredAt must be a Date, a string or { unixMicros }");
  }
  const rest = ((micros % 1000n) + 1000n) % 1000n;
  const ms = Number((micros - rest) / 1000n);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) {
    throw new TypeError("vitnum: occurredAt is outside the years 0000 to 9999");
  }
  return `${date.toISOString().slice(0, -1)}${String(rest).padStart(3, "0")}Z`;
}

function base(url: unknown): string {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    throw new TypeError("vitnum: url must be an http or https URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("vitnum: url is not a valid URL");
  }
  const secure =
    parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname));
  if (!secure || /^[^:]+:\/\/[^/?#]*@/.test(url) || url.includes("?") || url.includes("#")) {
    throw new TypeError(
      "vitnum: url must be https (http only on loopback), with no user, query or fragment",
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function valid(key: unknown): key is string {
  if (typeof key !== "string" || !key.startsWith("vtn_")) return false;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 33 || c > 126) return false;
  }
  return true;
}

function env(name: string): string | undefined {
  const process = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  return process?.env?.[name];
}

function positive(name: string, given: unknown, fallback: number): number {
  const value = given === undefined ? fallback : given;
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError(`vitnum: ${name} must be a positive integer`);
  }
  return value as number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
