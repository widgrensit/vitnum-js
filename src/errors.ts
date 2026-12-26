export type VitnumErrorKind =
  "unauthorized" | "event_id_conflict" | "invalid_event" | "refused" | "unavailable";

export type UnavailableReason =
  | "status_429"
  | "status_502"
  | "status_503"
  | "status_504"
  /** An attempt timed out, a TLS handshake timeout included. */
  | "timeout"
  /** Refused, reset or lost connection, DNS failure, other network failure, or an aborted signal. */
  | "connection"
  /** Certificate or TLS failure; not retried. */
  | "tls"
  /** Bad local configuration found at send time; not retried. */
  | "config"
  | "malformed_receipt"
  /** The env key is missing or invalid at send time. */
  | "key_unavailable"
  /** The source is closed. */
  | "source_closed";

/** The server's or the network's answer to a send, when it is not a receipt. */
export abstract class VitnumError extends Error {
  abstract readonly kind: VitnumErrorKind;
}

/** 401: the key was not accepted. */
export class UnauthorizedError extends VitnumError {
  readonly kind = "unauthorized";
  override readonly name = "UnauthorizedError";

  constructor() {
    super("vitnum: the key was not accepted");
  }
}

/** 409: the event id is already stored for a different event. */
export class EventIdConflictError extends VitnumError {
  readonly kind = "event_id_conflict";
  override readonly name = "EventIdConflictError";

  constructor() {
    super("vitnum: the event id is already used by a different event");
  }
}

/** 400 naming the field the server refused and why. */
export class InvalidEventError extends VitnumError {
  readonly kind = "invalid_event";
  override readonly name = "InvalidEventError";

  constructor(
    readonly field: string,
    readonly code: string,
  ) {
    super(`vitnum: invalid event field ${field}: ${code}`);
  }
}

/**
 * Any other answer that retrying cannot change, redirects included. `code` is
 * the body's `error` string, else `unknown`. A browser's opaque redirect has
 * status 0.
 */
export class RefusedError extends VitnumError {
  readonly kind = "refused";
  override readonly name = "RefusedError";

  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`vitnum: refused with status ${status}: ${code}`);
  }
}

/**
 * The server could not be reached, stayed busy until the attempts or the
 * deadline ran out, or gave an answer that is not a receipt. The underlying
 * error, if any, is `cause`.
 */
export class UnavailableError extends VitnumError {
  readonly kind = "unavailable";
  override readonly name = "UnavailableError";

  constructor(
    readonly reason: UnavailableReason,
    options?: { cause?: unknown },
  ) {
    super(`vitnum: unavailable: ${reason}`, options?.cause === undefined ? undefined : options);
  }
}
