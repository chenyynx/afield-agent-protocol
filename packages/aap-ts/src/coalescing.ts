import { AapError } from "./errors.js";

/** Default maximum number of distinct coalesced watch frames buffered per slow subscriber. */
export const DEFAULT_WATCH_MAX_BUFFERED_FRAMES = 512;

/** Default maximum approximate buffered payload bytes per slow subscriber before snapshot resync. */
export const DEFAULT_WATCH_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/**
 * Computes a coalescing key for replaceable AAP watch events across all 5 watch streams
 * (`WatchEvent`, `SlotWatchEvent`, `SlotsWatchEvent`, `SessionsWatchEvent`, `AgentsWatchEvent`).
 *
 * Returns `null` for snapshot and deletion barriers that must not coalesce across their boundaries.
 */
export function eventCoalesceKey(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const ev = data as Record<string, unknown>;
  switch (ev.type) {
    case "item_upsert": {
      const item = ev.item as Record<string, unknown> | undefined;
      if (typeof ev.turn_id === "string" && item && typeof item.id === "string") {
        return JSON.stringify(["item", ev.turn_id, item.id]);
      }
      return null;
    }
    case "turn_upsert": {
      const turn = ev.turn as Record<string, unknown> | undefined;
      return turn && typeof turn.id === "string" ? `turn:${turn.id}` : null;
    }
    case "session_upsert": {
      const session = ev.session as Record<string, unknown> | undefined;
      return session && typeof session.id === "string" ? `session:${session.id}` : "session";
    }
    case "agent_upsert": {
      const agent = ev.agent as Record<string, unknown> | undefined;
      return agent && typeof agent.id === "string" ? `agent:${agent.id}` : "agent";
    }
    case "load_upsert":
      return "load";
    case "interactions_upsert":
      return "interactions";
    case "queued_upsert":
      return "queued";
    case "slot_summary_upsert": {
      const slot = ev.slot as Record<string, unknown> | undefined;
      return slot && typeof slot.id === "string" ? `slot_summary:${slot.id}` : null;
    }
    default:
      return null;
  }
}

/** Returns `true` if `data` is a full-state snapshot frame for any of the 5 AAP watch streams. */
export function isSnapshotEvent(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  switch ((data as { type?: unknown }).type) {
    case "snapshot":
    case "slot_snapshot":
    case "slots_snapshot":
    case "sessions_snapshot":
    case "agents_snapshot":
      return true;
    default:
      return false;
  }
}

/**
 * Allocation-free approximate payload byte estimator used only when buffering events for a slow consumer.
 * Avoids `JSON.stringify` allocations while tracking memory growth from large tool outputs/diffs/logs.
 */
export function estimateEventBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "string":
      return value.length * 2;
    case "number":
    case "boolean":
      return 8;
    case "bigint":
      return 16;
    case "object": {
      if (depth >= 32) return 64;
      if (Array.isArray(value)) {
        let total = 16;
        for (let i = 0; i < value.length; i++) {
          total += estimateEventBytes(value[i], depth + 1);
        }
        return total;
      }
      if (ArrayBuffer.isView(value)) return value.byteLength;
      if (value instanceof ArrayBuffer) return value.byteLength;
      const obj = value as Record<string, unknown>;
      let total = 32;
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        total += key.length * 2 + estimateEventBytes(obj[key], depth + 1);
      }
      return total;
    }
    default:
      return 4;
  }
}

export interface CoalescingWatchQueueOptions<T> {
  /** Max distinct coalesced events held in memory before degrading to a fresh snapshot. Default `512`. */
  maxBufferedFrames?: number;
  /** Max approximate buffered bytes held in memory before degrading to a fresh snapshot. Default `8 MiB`. */
  maxBufferedBytes?: number;
  /**
   * Lazily materializes a fresh full snapshot when a slow consumer resumes after backlog overflow.
   * Return `null` when the watched resource no longer exists.
   */
  buildSnapshot?: () => T | null | Promise<T | null>;
  /**
   * Identifies terminal events (e.g. `session_deleted` on `watchSession`, `slot_deleted` on `watchSlot`)
   * that must never be dropped or shadowed by a pending snapshot resync.
   */
  isTerminalEvent?: (event: T) => boolean;
  /**
   * When `true` (default), an incoming full-state snapshot supersedes older buffered non-terminal events.
   */
  supersedeOnSnapshot?: boolean;
  /** Invoked once when the queue closes, aborts, or fails. */
  onClose?: () => void;
}

interface BufferedEntry<T> {
  value: T;
  bytes: number;
}

/**
 * Bounded per-entity coalescing queue for AAP watch subscriptions.
 *
 * - Fast path (active awaiting consumer): zero buffering and zero byte-counting overhead.
 * - Slow consumer path: replaceable events overwrite prior stale frames for the same entity ID in place
 *   while preserving arrival order across distinct entities and barrier ordering across deletions.
 * - Overflow path: never blindly drops an individual delta; clears stale backlog and lazily emits one
 *   fresh full snapshot via `buildSnapshot` when the consumer resumes (or fails with retryable
 *   `slow_consumer` when no snapshot builder is available).
 */
export class CoalescingWatchQueue<T> implements AsyncIterable<T> {
  private readonly buffer = new Map<string | symbol, BufferedEntry<T>>();
  private readonly maxBufferedFrames: number;
  private readonly maxBufferedBytes: number;
  private readonly buildSnapshot?: () => T | null | Promise<T | null>;
  private readonly isTerminalEvent?: (event: T) => boolean;
  private readonly supersedeOnSnapshot: boolean;
  private readonly onClose?: () => void;

  private currentBytes = 0;
  private coalescingGroup = 0;
  private pushedCount = 0;
  private resyncPending = false;
  private waiter: { resolve: (res: IteratorResult<T>) => void; reject: (err: unknown) => void } | null = null;
  private closed = false;
  private aborted = false;
  private failed = false;
  private failure: unknown = undefined;
  private cleanupDone = false;
  private removeAbortListener?: () => void;

  constructor(options: CoalescingWatchQueueOptions<T> = {}) {
    this.maxBufferedFrames = Math.max(1, options.maxBufferedFrames ?? DEFAULT_WATCH_MAX_BUFFERED_FRAMES);
    this.maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? DEFAULT_WATCH_MAX_BUFFERED_BYTES);
    this.buildSnapshot = options.buildSnapshot;
    this.isTerminalEvent = options.isTerminalEvent;
    this.supersedeOnSnapshot = options.supersedeOnSnapshot ?? true;
    this.onClose = options.onClose;
  }

  get bufferedFrames(): number {
    return this.buffer.size;
  }

  get bufferedBytes(): number {
    return this.currentBytes;
  }

  get isResyncPending(): boolean {
    return this.resyncPending;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  observeAbort(signal?: AbortSignal): void {
    if (!signal) return;
    if (signal.aborted) {
      this.abort();
      return;
    }
    const onAbort = () => this.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    this.removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  }

  push(value: T): void {
    if (this.closed) return;

    const isFirstPush = this.pushedCount === 0;
    this.pushedCount += 1;

    // Fast path: consumer is already waiting and nothing is queued ahead of it.
    if (this.waiter && this.buffer.size === 0 && !this.resyncPending) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve({ value, done: false });
      return;
    }

    // Terminal events (e.g. watched session/slot deleted) always supersede a pending resync and never drop.
    if (this.isTerminalEvent?.(value)) {
      if (this.resyncPending) {
        this.resyncPending = false;
        this.clearBuffer();
      }
      const bytes = estimateEventBytes(value);
      this.buffer.set(Symbol(), { value, bytes });
      this.currentBytes += bytes;
      this.coalescingGroup += 1;
      this.wakeWaiter();
      return;
    }

    // Already degraded to a lazy snapshot resync: absorb subsequent non-terminal updates in O(1).
    if (this.resyncPending) {
      return;
    }

    // Full snapshot frames supersede any older buffered non-terminal deltas/snapshots.
    if (this.supersedeOnSnapshot && isSnapshotEvent(value)) {
      const bytes = estimateEventBytes(value);
      this.clearBuffer();
      if (!isFirstPush && bytes > this.maxBufferedBytes && this.buildSnapshot) {
        this.resyncPending = true;
        this.wakeWaiter();
        return;
      }
      this.buffer.set(Symbol(), { value, bytes });
      this.currentBytes = bytes;
      this.coalescingGroup += 1;
      this.wakeWaiter();
      return;
    }

    const bytes = estimateEventBytes(value);
    const coalesceKey = eventCoalesceKey(value);
    const mapKey: string | symbol = coalesceKey === null ? Symbol() : `${this.coalescingGroup}:${coalesceKey}`;
    const existing = this.buffer.get(mapKey);
    const nextCount = existing ? this.buffer.size : this.buffer.size + 1;
    const nextBytes = this.currentBytes - (existing?.bytes ?? 0) + bytes;

    if (nextCount > this.maxBufferedFrames || nextBytes > this.maxBufferedBytes) {
      this.handleOverflow();
      return;
    }

    if (existing) {
      // Delete before setting so the updated entity stays in arrival order relative to other entities.
      this.buffer.delete(mapKey);
      this.currentBytes -= existing.bytes;
    }
    this.buffer.set(mapKey, { value, bytes });
    this.currentBytes += bytes;
    if (coalesceKey === null) {
      this.coalescingGroup += 1;
    }
    this.wakeWaiter();
  }

  /** Pops the next already-buffered item synchronously without triggering lazy snapshot materialization. */
  shiftBuffered(): T | undefined {
    const first = this.buffer.entries().next();
    if (first.done) return undefined;
    const [key, entry] = first.value;
    this.buffer.delete(key);
    this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
    return entry.value;
  }

  /**
   * Graceful producer completion: buffered events (such as a terminal `session_deleted`) still drain
   * before the iterator finishes with `done: true`.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.runCleanupOnce();
    if (this.waiter && this.buffer.size === 0 && !this.resyncPending) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve({ value: undefined as unknown as T, done: true });
    }
  }

  /** Consumer-side cancellation (`AbortSignal` or `iterator.return()`): discards queued frames immediately. */
  abort(): void {
    if (this.aborted && this.closed) return;
    this.aborted = true;
    this.closed = true;
    this.resyncPending = false;
    this.clearBuffer();
    this.runCleanupOnce();
    if (this.waiter) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve({ value: undefined as unknown as T, done: true });
    }
  }

  /** Producer failure: clears stale frames and delivers the error to the consumer. */
  fail(err: unknown): void {
    if (this.closed) return;
    this.failed = true;
    this.failure = err;
    this.closed = true;
    this.resyncPending = false;
    this.clearBuffer();
    this.runCleanupOnce();
    if (this.waiter) {
      const { reject } = this.waiter;
      this.waiter = null;
      this.failed = false;
      this.failure = undefined;
      reject(err);
    }
  }

  private clearBuffer(): void {
    this.buffer.clear();
    this.currentBytes = 0;
    this.coalescingGroup += 1;
  }

  private handleOverflow(): void {
    this.clearBuffer();
    if (this.buildSnapshot) {
      this.resyncPending = true;
      this.wakeWaiter();
      return;
    }
    this.fail(new AapError("internal", "slow_consumer", { retryable: true }));
  }

  private wakeWaiter(): void {
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = null;
    this.pullNext().then(waiter.resolve, waiter.reject);
  }

  private runCleanupOnce(): void {
    if (this.cleanupDone) return;
    this.cleanupDone = true;
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
    this.onClose?.();
  }

  private pullNext(): Promise<IteratorResult<T>> {
    while (true) {
      if (this.aborted) {
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      }
      if (this.buffer.size > 0) {
        return Promise.resolve({ value: this.shiftBuffered() as T, done: false });
      }
      if (this.resyncPending) {
        this.resyncPending = false;
        if (!this.buildSnapshot) continue;
        let built: T | null | Promise<T | null>;
        try {
          built = this.buildSnapshot();
        } catch (err) {
          return Promise.reject(err);
        }
        if (built !== null && typeof (built as PromiseLike<T | null>).then === "function") {
          return Promise.resolve(built).then((snap) => {
            if (this.aborted) {
              return { value: undefined as unknown as T, done: true };
            }
            if (this.failed) {
              const err = this.failure;
              this.failed = false;
              this.failure = undefined;
              throw err;
            }
            if (snap !== null) {
              return { value: snap, done: false };
            }
            return this.pullNext();
          });
        }
        if (built !== null) {
          return Promise.resolve({ value: built as T, done: false });
        }
        continue;
      }
      if (this.failed) {
        const err = this.failure;
        this.failed = false;
        this.failure = undefined;
        return Promise.reject(err);
      }
      if (this.closed) {
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      }
      return new Promise<IteratorResult<T>>((resolve, reject) => {
        this.waiter = { resolve, reject };
      });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.pullNext(),
      return: () => {
        this.abort();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    };
  }
}
