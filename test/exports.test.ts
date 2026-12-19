import assert from "node:assert/strict";
import { it } from "node:test";
import type {
  ClientOptions,
  Content,
  Event,
  Fetch,
  FetchInit,
  FetchResponse,
  Instant,
  Receipt,
  SendOptions,
  UnavailableReason,
  VitnumErrorKind,
} from "../src/index.js";
import * as vitnum from "../src/index.js";

// Every type exported by v0.1.0 must still be exported; tsc fails otherwise.
export type V010Types =
  | ClientOptions
  | Content
  | Event
  | Fetch
  | FetchInit
  | FetchResponse
  | Instant
  | Receipt
  | SendOptions
  | UnavailableReason
  | VitnumErrorKind;

it("keeps every value exported by v0.1.0", () => {
  const names = [
    "Client",
    "EventIdConflictError",
    "InvalidEventError",
    "RefusedError",
    "UnauthorizedError",
    "UnavailableError",
    "VERSION",
    "VitnumError",
    "canonical",
    "canonicalText",
    "commitment",
    "commitmentOf",
    "newEventId",
  ];
  for (const name of names) assert.ok(name in vitnum, name);
});
