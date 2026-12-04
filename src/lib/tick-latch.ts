/**
 * One poll tick at a time, shared by DeviceFlowController and WriteUpgradeController.
 *
 * Both start a tick on an interval, and a tick is two requests: register, then poll.
 * When a tick outlasts the interval the next one used to start beside it, register
 * again and poll again. The second poll asked the server a second time for a release
 * it hands out exactly once. BoundedDelivery (one-shot-delivery.ts) already keeps the
 * callback from running twice, and the release is held in memory, so nothing was lost;
 * this latch keeps the second request from being sent at all.
 *
 * The latch is bounded. The API clients set no timeout of their own, so a request on a
 * dead connection can wait for minutes. A holder older than `staleAfterMs` is passed
 * over, and polling carries on beside it, as it did before the latch existed. When the
 * stale tick does return, its `leave` is ignored: the latch belongs to its successor.
 */
export class TickLatch {
  private holder = 0;
  private heldSince = 0;
  private lastTicket = 0;

  constructor(private readonly staleAfterMs = 30_000) {}

  /** Take the latch. Null when a tick younger than the bound still holds it. */
  enter(): number | null {
    const now = Date.now();
    if (this.holder !== 0 && now - this.heldSince < this.staleAfterMs) return null;
    this.lastTicket += 1;
    this.holder = this.lastTicket;
    this.heldSince = now;
    return this.holder;
  }

  /** Give the latch back. A ticket that no longer holds it changes nothing. */
  leave(ticket: number): void {
    if (this.holder === ticket) this.holder = 0;
  }
}
