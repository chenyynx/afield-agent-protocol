import { CoalescingWatchQueue, eventCoalesceKey } from "../coalescing.js";
import { AapError, type RpcErrorShape } from "../errors.js";
import { dispatchStream, dispatchUnary, type AapHandler, type AapTransportClient, type CallOptions } from "../protocol.js";

export type ClientFrame =
  | { t: "req"; id: string; method: string; params: Record<string, unknown> }
  | { t: "sub"; id: string; method: string; params: Record<string, unknown> }
  | { t: "cancel"; id: string };

export type AgentFrame =
  | { t: "res"; id: string; ok: true; result: unknown }
  | { t: "res"; id: string; ok: false; error: RpcErrorShape }
  | { t: "ev"; id: string; data: unknown }
  | { t: "end"; id: string; error?: RpcErrorShape };

export interface FramePeer {
  /**
   * Sends a serialized frame. Returns `false` if the underlying transport buffer is experiencing backpressure,
   * in which case the server's CoalescingOutbox holds and coalesces subsequent replaceable events until `onDrain`.
   */
  send(frame: ClientFrame | AgentFrame): boolean;
  onFrame(listener: (frame: ClientFrame | AgentFrame) => void): void;
  onDrain?(listener: () => void): void;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

class SubscriptionCoalescingOutbox {
  private readonly queue = new Map<string | symbol, AgentFrame>();
  private coalescingGroup = 0;
  private ending = false;

  constructor(private readonly maxBufferedFrames = 1024) {}

  get hasEvents(): boolean {
    return this.queue.size > 0;
  }

  get finished(): boolean {
    return this.ending && this.queue.size === 0;
  }

  enqueueEvent(subId: string, data: unknown): boolean {
    const coalesceKey = eventCoalesceKey(data);
    const key = coalesceKey === null ? Symbol() : `${this.coalescingGroup}:${coalesceKey}`;
    // Delete before setting so the replacement stays in arrival order with other updates.
    this.queue.delete(key);
    if (this.queue.size >= this.maxBufferedFrames) return false;
    this.queue.set(key, { t: "ev", id: subId, data });
    // Snapshots and deletions bound the range in which events can be combined.
    if (coalesceKey === null) this.coalescingGroup++;
    return true;
  }

  enqueueEnd(id: string, error?: RpcErrorShape): void {
    this.ending = true;
    this.queue.set(Symbol(), { t: "end", id, ...(error ? { error } : {}) });
  }

  drain(send: (frame: AgentFrame) => boolean): boolean {
    for (const [key, frame] of this.queue) {
      this.queue.delete(key);
      if (!send(frame)) return false;
    }
    return true;
  }
}

export class MultiplexedFrameServer {
  private readonly inFlight = new Map<string, AbortController>();
  private readonly subOutboxes = new Map<string, SubscriptionCoalescingOutbox>();
  private backpressured = false;
  private closed = false;

  constructor(
    private readonly peer: FramePeer,
    private readonly handler: AapHandler,
    private readonly options?: { maxCoalescedFramesPerSub?: number },
  ) {
    this.peer.onFrame((raw) => {
      if (!raw || typeof raw !== "object" || !("t" in raw)) return;
      const frame = raw as ClientFrame;
      if (frame.t === "req") {
        void this.handleReq(frame);
      } else if (frame.t === "sub") {
        void this.handleSub(frame);
      } else if (frame.t === "cancel") {
        this.handleCancel(frame.id);
      }
    });

    this.peer.onDrain?.(() => {
      this.backpressured = false;
      this.flushSubOutboxes();
    });

    this.peer.onClose(() => {
      this.cancelAll();
    });
  }

  private sendAgentFrame(frame: AgentFrame): boolean {
    if (this.closed) return true;
    const ok = this.peer.send(frame);
    if (!ok) this.backpressured = true;
    return ok;
  }

  private flushSubOutboxes(): void {
    for (const [id, outbox] of this.subOutboxes) {
      const writable = outbox.drain((frame) => this.sendAgentFrame(frame));
      if (outbox.finished) {
        this.inFlight.delete(id);
        this.subOutboxes.delete(id);
      }
      if (!writable) return;
    }
  }

  private async handleReq(frame: Extract<ClientFrame, { t: "req" }>): Promise<void> {
    const ac = new AbortController();
    this.inFlight.set(frame.id, ac);
    try {
      const result = await dispatchUnary(this.handler, frame.method, frame.params ?? {}, { signal: ac.signal });
      if (!ac.signal.aborted && !this.closed) {
        this.sendAgentFrame({ t: "res", id: frame.id, ok: true, result });
      }
    } catch (err) {
      if (!ac.signal.aborted && !this.closed) {
        const aapErr = AapError.fromUnknown(err);
        this.sendAgentFrame({ t: "res", id: frame.id, ok: false, error: aapErr.toJSON() });
      }
    } finally {
      this.inFlight.delete(frame.id);
    }
  }

  private async handleSub(frame: Extract<ClientFrame, { t: "sub" }>): Promise<void> {
    const ac = new AbortController();
    const outbox = new SubscriptionCoalescingOutbox(this.options?.maxCoalescedFramesPerSub ?? 1024);
    this.inFlight.set(frame.id, ac);
    this.subOutboxes.set(frame.id, outbox);

    let error: RpcErrorShape | undefined;
    try {
      const iterable = dispatchStream(this.handler, frame.method, frame.params ?? {}, { signal: ac.signal });
      for await (const item of iterable) {
        if (ac.signal.aborted || this.closed) return;
        if (this.backpressured || outbox.hasEvents) {
          if (!outbox.enqueueEvent(frame.id, item)) {
            this.handleCancel(frame.id);
            this.sendAgentFrame({
              t: "end",
              id: frame.id,
              error: new AapError("internal", "slow_consumer", { retryable: true }).toJSON(),
            });
            return;
          }
        } else {
          this.sendAgentFrame({ t: "ev", id: frame.id, data: item });
        }
      }
    } catch (err) {
      error = AapError.fromUnknown(err).toJSON();
    }
    if (ac.signal.aborted || this.closed) return;
    outbox.enqueueEnd(frame.id, error);
    if (!this.backpressured) this.flushSubOutboxes();
  }

  private handleCancel(id: string): void {
    // Idempotent no-op if unknown or already finished
    const ac = this.inFlight.get(id);
    if (!ac) return;
    this.inFlight.delete(id);
    this.subOutboxes.delete(id);
    ac.abort();
  }

  cancelAll(): void {
    this.closed = true;
    for (const ac of this.inFlight.values()) {
      ac.abort();
    }
    this.inFlight.clear();
    this.subOutboxes.clear();
  }

  async close(): Promise<void> {
    this.cancelAll();
    await this.peer.close();
  }
}

export class MultiplexedFrameClient implements AapTransportClient {
  private nextId = 1;
  private closed = false;

  private readonly pendingReq = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; cleanupAbort?: () => void }
  >();

  private readonly activeSubs = new Map<
    string,
    {
      push: (val: unknown) => void;
      end: (err?: Error) => void;
    }
  >();

  constructor(private readonly peer: FramePeer) {
    this.peer.onFrame((raw) => {
      if (!raw || typeof raw !== "object" || !("t" in raw)) return;
      const frame = raw as AgentFrame;
      if (frame.t === "res") {
        const entry = this.pendingReq.get(frame.id);
        // Silently ignore in-flight frames for cancelled/unknown IDs
        if (!entry) return;
        this.pendingReq.delete(frame.id);
        entry.cleanupAbort?.();
        if (frame.ok) {
          entry.resolve(frame.result);
        } else {
          entry.reject(AapError.fromShape(frame.error));
        }
      } else if (frame.t === "ev") {
        const sub = this.activeSubs.get(frame.id);
        if (!sub) return; // Silently drop in-flight frames after cancel
        sub.push(frame.data);
      } else if (frame.t === "end") {
        const sub = this.activeSubs.get(frame.id);
        if (!sub) return;
        this.activeSubs.delete(frame.id);
        sub.end(frame.error ? AapError.fromShape(frame.error) : undefined);
      }
    });

    this.peer.onClose(() => {
      this.closed = true;
      const err = new AapError("internal", "Transport connection closed", { retryable: true });
      for (const [, req] of this.pendingReq) {
        req.cleanupAbort?.();
        req.reject(err);
      }
      this.pendingReq.clear();
      for (const [, sub] of this.activeSubs) {
        sub.end(err);
      }
      this.activeSubs.clear();
    });
  }

  private allocateId(): string {
    // Strictly monotonic, never reused on the same connection
    const id = String(this.nextId);
    this.nextId += 1;
    return id;
  }

  unary<TRes>(method: string, params: Record<string, unknown>, options?: CallOptions): Promise<TRes> {
    if (this.closed) {
      return Promise.reject(new AapError("internal", "Transport connection is closed", { retryable: true }));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new AapError("cancelled", "Request aborted before send"));
    }

    const id = this.allocateId();
    return new Promise<TRes>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      if (options?.signal) {
        onAbort = () => {
          if (this.pendingReq.delete(id)) {
            this.peer.send({ t: "cancel", id });
            reject(new AapError("cancelled", "Request cancelled by caller"));
          }
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pendingReq.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        cleanupAbort:
          options?.signal && onAbort ? () => options.signal!.removeEventListener("abort", onAbort!) : undefined,
      });

      this.peer.send({ t: "req", id, method, params });
    });
  }

  stream<TEv>(method: string, params: Record<string, unknown>, options?: CallOptions): AsyncIterable<TEv> {
    if (this.closed) {
      throw new AapError("internal", "Transport connection is closed", { retryable: true });
    }
    const id = this.allocateId();
    let started = false;
    const sendCancel = () => {
      if (this.activeSubs.delete(id)) {
        if (!this.closed) {
          this.peer.send({ t: "cancel", id });
        }
      }
    };
    const queue = new CoalescingWatchQueue<TEv>({
      onClose: sendCancel,
    });
    queue.observeAbort(options?.signal);

    const startIfNeeded = () => {
      if (started || queue.isClosed) return;
      started = true;
      this.activeSubs.set(id, {
        push: (val) => queue.push(val as TEv),
        end: (err) => {
          if (err) queue.fail(err);
          else queue.close();
        },
      });
      this.peer.send({ t: "sub", id, method, params });
    };

    return {
      [Symbol.asyncIterator](): AsyncIterator<TEv> {
        startIfNeeded();
        return queue[Symbol.asyncIterator]();
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.peer.close();
  }
}
