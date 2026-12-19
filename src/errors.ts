export type VitnumErrorKind =
  "unauthorized" | "event_id_conflict" | "invalid_event" | "refused" | "unavailable";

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
 * The server could not be reached or stayed busy until the attempts or the
 * deadline ran out. `reason` is `status_<n>`, `timeout`, `malformed_receipt`,
 * `key_unavailable`, `transport` or the transport's error code, such as
 * `ECONNREFUSED` or `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
 */
export class UnavailableError extends VitnumError {
  readonly kind = "unavailable";
  override readonly name = "UnavailableError";

  constructor(
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`vitnum: unavailable: ${reason}`, options);
  }
}
