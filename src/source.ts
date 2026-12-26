import {
  Client,
  type Event,
  encoded,
  post,
  type Receipt,
  rfc3339,
  type SendOptions,
} from "./client.js";
import { ownEventId, sourceId } from "./crypto.js";
import { RefusedError, UnavailableError, VitnumError } from "./errors.js";

const PENDING = 10000;
const UNSENT = 1000;
const IN_FLIGHT = 64;
const RETRY = 5000;

declare global {
  interface SymbolConstructor {
    readonly asyncDispose: unique symbol;
  }
}

export interface SourceOptions {
  client: Client;
  /** The one AI system the source sends for. */
  aiSystem: string;
}

interface Own {
  id: string;
  text: string;
}

type Outcome = Receipt | "refused" | "unknown";

/**
 * One sending process for one AI system. It numbers every event it sends, so
 * the server can tell an event that never arrived from one that never
 * happened. See the README.
 */
export class Source {
  /** Random, 26 characters of lowercase base32. */
  readonly id = sourceId();
  readonly aiSystem: string;
  readonly #client: Client;
  readonly #pending = new Map<string, number>();
  readonly #unsent = new Map<number, Own>();
  readonly #flying = new Set<number>();
  #next = 1;
  #last = performance.now();
  #interval: number | undefined;
  #beat: ReturnType<typeof setTimeout> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: SourceOptions) {
    if (typeof options !== "object" || options === null) {
      throw new TypeError("vitnum: options must be an object");
    }
    if (!(options.client instanceof Client)) throw new TypeError("vitnum: client must be a Client");
    if (typeof options.aiSystem !== "string" || options.aiSystem === "") {
      throw new TypeError("vitnum: aiSystem must be a non-empty string");
    }
    this.#client = options.client;
    this.aiSystem = options.aiSystem;
  }

  /**
   * Send one event with the next number, or with the number it already has
   * when it is sent again after an `UnavailableError`.
   */
  async send(event: Event, options: SendOptions = {}): Promise<Receipt> {
    const text = encoded(event);
    if (event.aiSystem !== this.aiSystem) {
      throw new TypeError("vitnum: the event is for another AI system than the source");
    }
    if (this.#closed) throw new UnavailableError("source_closed");
    const seq = this.#number(event.eventId);
    let receipt: Receipt;
    try {
      receipt = await post(this.#client, numbered(text, this.id, seq), event.eventId, options);
    } catch (error) {
      this.#sent(event.eventId, seq, outcome(error));
      throw error;
    }
    this.#sent(event.eventId, seq, receipt);
    return receipt;
  }

  /** Send what is waiting, then `vitnum.source_closed` with the last number. */
  async close(): Promise<void> {
    if (this.#closed) throw new UnavailableError("source_closed");
    this.#closed = true;
    clearTimeout(this.#beat);
    clearTimeout(this.#retry);
    const last = this.#own("vitnum.source_closed", this.#next++);
    const waiting = [...this.#unsent].sort(([a], [b]) => a - b);
    this.#unsent.clear();
    const until = performance.now() + this.#client.deadline;
    for (const [, own] of waiting) {
      if (performance.now() >= until) break;
      await post(this.#client, own.text, own.id, {}).catch(() => {});
    }
    await post(this.#client, last.text, last.id, {});
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.#closed) await this.close();
  }

  toJSON(): object {
    return { id: this.id, aiSystem: this.aiSystem };
  }

  #number(eventId: string): number {
    const held = this.#pending.get(eventId);
    if (held !== undefined) return held;
    const seq = this.#take();
    if (this.#pending.size >= PENDING) {
      const [oldest] = this.#pending.keys();
      this.#pending.delete(oldest as string);
    }
    this.#pending.set(eventId, seq);
    return seq;
  }

  #take(): number {
    this.#last = performance.now();
    this.#schedule();
    return this.#next++;
  }

  #sent(eventId: string, seq: number, result: Outcome): void {
    if (result !== "unknown" && this.#pending.get(eventId) === seq) this.#pending.delete(eventId);
    if (result === "refused") this.#fill(seq);
    else if (result !== "unknown") this.#learn(result);
  }

  // A refused event never reached the chain: a vitnum.refused takes its number.
  #fill(seq: number): void {
    const own = this.#own("vitnum.refused", seq);
    if (this.#closed) {
      post(this.#client, own.text, own.id, {}).catch(() => {});
      return;
    }
    this.#keep(seq, own);
    if (this.#flying.size < IN_FLIGHT) this.#launch(seq, own);
  }

  #learn(receipt: Receipt): void {
    const n = receipt.heartbeatInterval;
    this.#interval = typeof n === "number" ? n : undefined;
    this.#schedule();
  }

  #schedule(): void {
    clearTimeout(this.#beat);
    this.#beat = undefined;
    if (this.#interval === undefined || this.#closed) return;
    const ms = this.#last + this.#interval * 1000 - performance.now();
    this.#beat = unref(setTimeout(() => this.#heartbeat(), Math.max(0, ms)));
  }

  // A heartbeat still waiting is sent again instead of taking a new number.
  #heartbeat(): void {
    if (this.#unsent.size > 0) {
      this.#last = performance.now();
      this.#schedule();
    } else {
      const seq = this.#take();
      this.#keep(seq, this.#own("vitnum.heartbeat", seq));
    }
    this.#pump();
  }

  #pump(): void {
    const due = [...this.#unsent]
      .filter(([seq]) => !this.#flying.has(seq))
      .sort(([a], [b]) => a - b)
      .slice(0, IN_FLIGHT - this.#flying.size);
    for (const [seq, own] of due) this.#launch(seq, own);
  }

  #launch(seq: number, own: Own): void {
    this.#flying.add(seq);
    post(this.#client, own.text, own.id, {}).then(
      (receipt) => this.#landed(seq, own, receipt),
      (error: unknown) => this.#landed(seq, own, outcome(error)),
    );
  }

  #landed(seq: number, own: Own, result: Outcome): void {
    this.#flying.delete(seq);
    if (this.#closed) return;
    if (result === "unknown") {
      this.#keep(seq, own);
    } else {
      this.#unsent.delete(seq);
      if (result !== "refused") this.#learn(result);
    }
    this.#retried();
  }

  #retried(): void {
    if (this.#unsent.size === 0 || this.#retry !== undefined) return;
    this.#retry = unref(
      setTimeout(() => {
        this.#retry = undefined;
        this.#pump();
        this.#retried();
      }, RETRY),
    );
  }

  #keep(seq: number, own: Own): void {
    if (!this.#unsent.has(seq) && this.#unsent.size >= UNSENT) {
      this.#unsent.delete(Math.min(...this.#unsent.keys()));
    }
    this.#unsent.set(seq, own);
  }

  #own(kind: string, seq: number): Own {
    const id = ownEventId();
    const text = JSON.stringify({
      event_id: id,
      ai_system: this.aiSystem,
      kind,
      occurred_at: rfc3339(new Date()),
      source: this.id,
      source_seq: seq,
    });
    return { id, text };
  }
}

function numbered(text: string, source: string, seq: number): string {
  return `${text.slice(0, -1)},"source":"${source}","source_seq":${seq}}`;
}

// Whether the server stored the event: a 4xx says no, anything else may be
// either. A source_seq_conflict means the number is taken, maybe by this event.
function outcome(error: unknown): "refused" | "unknown" {
  if (error instanceof RefusedError) {
    return error.status < 500 && error.code !== "source_seq_conflict" ? "refused" : "unknown";
  }
  return error instanceof VitnumError && error.kind !== "unavailable" ? "refused" : "unknown";
}

function unref<T>(timer: T): T {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}
