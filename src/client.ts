import { jitter } from "./crypto.js";
import {
  EventIdConflictError,
  InvalidEventError,
  RefusedError,
  UnauthorizedError,
  UnavailableError,
  type UnavailableReason,
  VitnumError,
} from "./errors.js";
import { VERSION } from "./version.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_WAIT = 2000;
const MAX_TIMER = 2147483647;
const LIMIT = 65536;
const encoder = new TextEncoder();
// https://fetch.spec.whatwg.org/#bad-port
const BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/** A point in time: a `Date`, an RFC 3339 string sent as it is, or microseconds since the epoch. */
export type Instant = Date | string | { unixMicros: bigint | number };

interface EventFields {
  /** Stable across retries, so the server never records the event twice. No personal data. */
  eventId: string;
  aiSystem: string;
  /** For example `model.call` or `tool.call`. No personal data. */
  kind: string;
  occurredAt: Instant;
  traceId?: string | undefined;
  parentEventId?: string | undefined;
}

/** The event content: sent as it is, as a hash, or left out. */
export type Content =
  | {
      /** A JSON object, sent as it is. */
      payload?: object | undefined;
      payloadHash?: undefined;
    }
  | {
      payload?: undefined;
      /** 64 lowercase hex digits, for example from `commitmentOf`. */
      payloadHash?: string | undefined;
    };

export type Event = EventFields & Content;

export interface SendOptions {
  /** Aborting it stops the send with `UnavailableError("connection")`. */
  signal?: AbortSignal | undefined;
}

export interface Receipt {
  eventId: string;
  sequenceNum: number;
  eventHash: string;
  stream?: string;
  contentMode?: string;
  /** The AI system's heartbeat interval in seconds now, or null for none. */
  heartbeatInterval?: number | null;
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
  /**
   * A `fetch` to use instead of the global one, for example one trusting a
   * private CA. It must resolve for every HTTP status, honour `redirect:
   * "manual"` and `signal`, and never put the request, its headers or the
   * key on the errors it throws.
   */
  fetch?: Fetch | undefined;
}

/**
 * The part of `fetch` the client uses; the global `fetch` and undici's both
 * fit. See `ClientOptions.fetch` for the contract.
 */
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
  /** True when the fetch followed a redirect; the answer is then refused. */
  redirected?: boolean;
  headers: { get(name: string): string | null };
  /** Read with a 64 KiB limit; `text()` is used only when there is no body stream. */
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

interface Request {
  id: string;
  key: string;
  headers: Record<string, string>;
  body: Uint8Array<ArrayBuffer>;
}

/** Sends an event body already encoded as JSON; for `Source`. */
export let post: (
  client: Client,
  text: string,
  id: string,
  options: SendOptions,
) => Promise<Receipt>;

type Outcome =
  | { retry: false; receipt: Receipt }
  | { retry: true; reason: UnavailableReason; wait: number; cause?: unknown };

export class Client {
  readonly url: string;
  readonly keyEnv: string | undefined;
  readonly timeout: number;
  readonly attempts: number;
  readonly deadline: number;
  readonly #key: string | undefined;
  readonly #fetch: Fetch;
  readonly #injected: boolean;

  static {
    post = (client, text, id, options) => client.#post(text, id, options);
  }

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
      const name = options.keyEnv === undefined ? "VITNUM_KEY" : options.keyEnv;
      if (typeof name !== "string" || name === "") {
        throw new TypeError("vitnum: keyEnv must be a non-empty string");
      }
      if (!valid(env(name))) {
        throw new TypeError(`vitnum: environment variable ${name} does not hold a valid vtn_ key`);
      }
      this.keyEnv = name;
    }
    this.timeout = positive("timeout", options.timeout, 5000, MAX_TIMER);
    this.attempts = positive("attempts", options.attempts, 3, Number.MAX_SAFE_INTEGER);
    this.deadline = positive("deadline", options.deadline, 10000, MAX_TIMER);
    const custom = options.fetch;
    if (custom !== undefined && typeof custom !== "function") {
      throw new TypeError("vitnum: fetch must be a function");
    }
    if (custom === undefined && typeof globalThis.fetch !== "function") {
      throw new TypeError("vitnum: no global fetch; pass one as the fetch option");
    }
    this.#injected = custom !== undefined;
    this.#fetch = custom ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Send one event and return its receipt; a retry of a stored event gets the
   * same receipt. Busy answers, 502, 504 and network failures are retried with
   * the same body until `attempts` or `deadline` runs out.
   */
  async send(event: Event, options: SendOptions = {}): Promise<Receipt> {
    return this.#post(encoded(event), event.eventId, options);
  }

  async #post(text: string, id: string, options: SendOptions): Promise<Receipt> {
    const body = encoder.encode(text);
    const { signal } = options;
    stopped(signal);
    const key = this.#key ?? env(this.keyEnv as string);
    if (!valid(key)) throw new UnavailableError("key_unavailable");
    if (!this.#usable()) throw new UnavailableError("config");
    const request: Request = {
      id,
      key,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": `vitnum-js/${VERSION}`,
      },
      body,
    };
    const until = performance.now() + this.deadline;
    const attempt = () =>
      this.#attempt(
        request,
        Math.max(1, Math.min(this.timeout, until - performance.now())),
        signal,
      );
    let outcome = await attempt();
    for (let n = 1; outcome.retry; n++) {
      if (n >= this.attempts || performance.now() + outcome.wait >= until) {
        throw new UnavailableError(outcome.reason, { cause: outcome.cause });
      }
      await sleep(outcome.wait, signal);
      stopped(signal);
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

  // Settings the client cannot override (Node's global fetch has no TLS or
  // proxy option) must not weaken it: no unverified TLS, no proxy for http.
  #usable(): boolean {
    const url = new URL(this.url);
    if (BAD_PORTS.has(Number(url.port))) return false;
    if (this.#injected) return true;
    if (url.protocol === "https:") return env("NODE_TLS_REJECT_UNAUTHORIZED") !== "0";
    return !proxied(url.hostname);
  }

  #attempt(request: Request, ms: number, signal: AbortSignal | undefined): Promise<Outcome> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException("The attempt timed out", "TimeoutError")),
      Math.ceil(ms),
    );
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    return this.#exchange(request, controller.signal)
      .catch((error: unknown) => this.#failed(error, signal, request.key))
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      });
  }

  async #exchange(request: Request, signal: AbortSignal): Promise<Outcome> {
    const response = await guard(
      this.#fetch(`${this.url}/v1/events`, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "manual",
        signal,
      }),
      signal,
    );
    // Browsers hide a redirect behind an opaque response with status 0; an
    // injected fetch may have followed one.
    if (response.type === "opaqueredirect" || response.redirected === true) {
      discard(response);
      throw new RefusedError(0, "unknown");
    }
    return answer(response, await read(response, signal), request.id);
  }

  #failed(error: unknown, signal: AbortSignal | undefined, key: string): Outcome {
    if (error instanceof VitnumError) throw error;
    stopped(signal);
    const reason = failure(error);
    const cause = this.#injected ? tag(error) : clean(error, key);
    if (reason === "tls" || reason === "config") throw new UnavailableError(reason, { cause });
    return { retry: true, reason, wait: 250 + jitter(), cause };
  }
}

// Rejects as soon as the signal aborts, even if the promise never settles.
function guard<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// The body as text, or undefined when it is larger than LIMIT.
async function read(response: FetchResponse, signal: AbortSignal): Promise<string | undefined> {
  const length = response.headers.get("content-length");
  if (length !== null && /^\s*\d+\s*$/.test(length) && Number(length) > LIMIT) {
    discard(response);
    return undefined;
  }
  if (!response.body) {
    const text = await guard(response.text(), signal);
    return encoder.encode(text).length > LIMIT ? undefined : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await guard(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) return undefined;
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function discard(response: FetchResponse): void {
  response.body?.cancel().catch(() => {});
}

function answer(response: FetchResponse, text: string | undefined, id: string): Outcome {
  const status = response.status;
  if (status === 200 || status === 201) {
    return { retry: false, receipt: receipt(decoded(text), id) };
  }
  if (status === 401) throw new UnauthorizedError();
  if (status === 409) {
    const conflict = code(decoded(text));
    if (conflict === "event_id_conflict" || conflict === "unknown")
      throw new EventIdConflictError();
    throw new RefusedError(409, conflict);
  }
  if (status === 400) {
    const body = decoded(text);
    if (
      body.error === "invalid_event" &&
      typeof body.field === "string" &&
      typeof body.code === "string"
    ) {
      if (!token(body.field)) throw new RefusedError(400, "unknown");
      throw new InvalidEventError(body.field, token(body.code) ? body.code : "unknown");
    }
    throw new RefusedError(400, code(body));
  }
  if (status === 429 || status === 503) {
    const wait = retryAfter(response.headers.get("retry-after"));
    if (wait > MAX_WAIT) throw new UnavailableError(`status_${status}` as const);
    return { retry: true, reason: `status_${status}` as const, wait: wait + jitter() };
  }
  if (status === 502 || status === 504) {
    return { retry: true, reason: `status_${status}` as const, wait: 250 + jitter() };
  }
  throw new RefusedError(status, code(decoded(text)));
}

function receipt(body: Record<string, unknown>, id: string): Receipt {
  const { event_id, sequence_num, event_hash, stream, content_mode, heartbeat_interval } = body;
  if (
    event_id !== id ||
    !Number.isSafeInteger(sequence_num) ||
    (sequence_num as number) < 0 ||
    typeof event_hash !== "string" ||
    !/^[0-9a-f]{64}$/.test(event_hash) ||
    !label(stream) ||
    !label(content_mode) ||
    !interval(heartbeat_interval)
  ) {
    throw new UnavailableError("malformed_receipt");
  }
  const out: Receipt = { eventId: id, sequenceNum: sequence_num as number, eventHash: event_hash };
  if (typeof stream === "string") out.stream = stream;
  if (typeof content_mode === "string") out.contentMode = content_mode;
  if (heartbeat_interval !== undefined) out.heartbeatInterval = heartbeat_interval as number | null;
  return out;
}

function interval(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 86400)
  );
}

function label(value: unknown): boolean {
  return value === undefined || value === null || token(value);
}

function decoded(text: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text ?? "");
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {}
  return {};
}

function code(body: Record<string, unknown>): string {
  return token(body.error) ? body.error : "unknown";
}

function token(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,64}$/.test(value);
}

/** Milliseconds asked for by a retry-after header: whole seconds, else 1 s. */
export function retryAfter(value: string | null): number {
  const match = value === null ? null : /^ *(\d+) *$/.exec(value);
  return match ? Number(match[1]) * 1000 : 1000;
}

const TLS =
  /CERT|SSL|TLS|SIGNATURE|ISSUER|SELF_SIGNED|HANDSHAKE|INVALID_PURPOSE|INVALID_CA|PATH_LENGTH|HOSTNAME_MISMATCH|CRL/i;
const CONFIG = /^(ERR_INVALID|UND_ERR_INVALID|ERR_PROXY_INVALID|UND_ERR_NOT_SUPPORTED)/;

// Sorts a fetch failure by its error codes and names, outermost first. Runtimes
// that give no code (Deno, Bun) are judged by their messages.
function failure(error: unknown): "timeout" | "connection" | "tls" | "config" {
  const codes: string[] = [];
  const messages: string[] = [];
  let timeout = false;
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") codes.push(code);
    if (e.name === "TimeoutError") timeout = true;
    messages.push(e.message);
  }
  if (timeout || codes.some((c) => /TIMEOUT|TIMEDOUT/.test(c))) return "timeout";
  if (codes.some((c) => TLS.test(c))) return "tls";
  if (codes.some((c) => CONFIG.test(c))) return "config";
  if (codes.length === 0 && messages.some((m) => /certificate|\btls\b|\bssl\b/i.test(m))) {
    return "tls";
  }
  return "connection";
}

function stopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UnavailableError("connection", { cause: signal.reason });
}

// The cause kept from the global fetch, or undefined when it could show the key.
export function clean(error: unknown, key: string): unknown {
  for (let e: unknown = error, depth = 0; e != null && depth < 8; depth++) {
    if (typeof e !== "object") return String(e).includes(key) ? undefined : error;
    const { message, stack } = e as { message?: unknown; stack?: unknown };
    if (`${message}${stack}`.includes(key)) return undefined;
    e = (e as { cause?: unknown }).cause;
  }
  return error;
}

// What is kept of an error from an injected fetch: its name and the first
// error code in its chain, never its message or other fields, which may hold
// the request and its headers.
function tag(error: unknown): Error {
  const out = new Error("");
  const name = error instanceof Error ? error.name : typeof error;
  out.name = token(name) ? name : "Error";
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (token(code)) {
      (out as Error & { code?: string }).code = code;
      break;
    }
  }
  return out;
}

// Whether Node's global fetch would send a request for this host via a proxy.
function proxied(host: string): boolean {
  const on =
    env("NODE_USE_ENV_PROXY") === "1" ||
    (globalThis as { process?: { execArgv?: string[] } }).process?.execArgv?.includes(
      "--use-env-proxy",
    ) === true;
  if (!on || !(env("HTTP_PROXY") || env("http_proxy"))) return false;
  const skip = `${env("NO_PROXY") ?? ""},${env("no_proxy") ?? ""}`.split(/[\s,]+/);
  return !skip.includes("*") && !skip.includes(host.replace(/^\[|\]$/g, ""));
}

/** The event as JSON, checked before anything is sent. */
export function encoded(event: Event): string {
  return JSON.stringify(wire(event));
}

function wire(event: Event): Record<string, unknown> {
  if (typeof event !== "object" || event === null)
    throw new TypeError("vitnum: event must be an object");
  const out: Record<string, unknown> = {
    event_id: required(event.eventId, "eventId"),
    ai_system: required(event.aiSystem, "aiSystem"),
    kind: own(required(event.kind, "kind")),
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

function own(kind: string): string {
  if (kind.startsWith("vitnum.")) {
    throw new TypeError("vitnum: kinds starting with vitnum. are kept for sources");
  }
  return kind;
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

// Deno without --allow-env throws on reading process.env.
function env(name: string): string | undefined {
  try {
    const process = (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process;
    return process?.env?.[name];
  } catch {
    return undefined;
  }
}

function positive(name: string, given: unknown, fallback: number, max: number): number {
  const value = given === undefined ? fallback : given;
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > max) {
    throw new TypeError(`vitnum: ${name} must be a positive integer up to ${max}`);
  }
  return value as number;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
