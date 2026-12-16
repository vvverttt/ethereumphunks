import { Observable } from 'rxjs';

/**
 * setInterval that stops polling while the tab is hidden.
 *
 * A tab left open in the background kept polling at full rate — the auction bar every 30 s,
 * the indexer block number every 60 s — and every tick is a Supabase request (the auction bar
 * adds RPC reads on top). Nobody is looking at a hidden tab, so its ticks are skipped. When the
 * tab is shown again and a tick was skipped, `fn` runs at once and the interval restarts from
 * there, so the visitor comes back to current data without two refreshes landing together.
 *
 * Returns a function that stops it.
 */
export function visibleInterval(fn: () => void, periodMs: number): () => void {
  let id: ReturnType<typeof setInterval>;
  let missed = false;

  const tick = () => {
    if (document.hidden) { missed = true; return; }
    fn();
  };
  const start = () => { id = setInterval(tick, periodMs); };
  const onVisibility = () => {
    if (document.hidden || !missed) return;
    missed = false;
    clearInterval(id);
    fn();
    start();
  };

  start();
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    clearInterval(id);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

/**
 * How often an auction view re-reads, given the time left (ms) and whether the visitor is signed in.
 * The countdown itself is worked out locally, so a read only refreshes the bid.
 * - Not signed in: every 10 minutes. They can't bid, so a fresher price changes nothing for them.
 * - Signed in: every 10 minutes while more than 15 minutes are left (or nothing is open), every 60 s
 *   in the last 15 minutes and the first 5 after the end (the result and the next auction show
 *   promptly), every 10 s in the last 2 minutes, when late bids keep extending the end.
 */
export function auctionPeriodMs(leftMs: number, signedIn: boolean): number {
  if (!signedIn) return 10 * 60_000;
  if (leftMs > 0 && leftMs < 2 * 60_000) return 10_000;
  if (leftMs > -5 * 60_000 && leftMs < 15 * 60_000) return 60_000;
  return 10 * 60_000;
}

/**
 * Auction refresh on the auctionPeriodMs cadence. Ticks every 10 s (free) and runs `load` only when the
 * current cadence is due, so signing in or reaching the last 15 minutes speeds it up within 10 s.
 * Paused while the tab is hidden.
 */
export function auctionPoll(load: () => void, endTimeMs: () => number, signedIn: () => boolean = () => false): () => void {
  let last = Date.now();
  return visibleInterval(() => {
    const period = auctionPeriodMs(endTimeMs() - Date.now(), signedIn());
    if (Date.now() - last >= period - 500) { last = Date.now(); load(); }
  }, 10_000);
}

/** visibleInterval as an Observable: emits on each tick the visitor can see; unsubscribe to stop. */
export function visibleTimer(periodMs: number): Observable<void> {
  return new Observable<void>((subscriber) => visibleInterval(() => subscriber.next(), periodMs));
}
