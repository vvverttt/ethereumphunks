import { IS_BOT } from '@/utils/is-bot';
import { Component, OnDestroy, OnInit, inject, input, signal, computed, ChangeDetectionStrategy } from '@angular/core';

import { RouterModule } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { formatEther } from 'viem';
import { firstValueFrom } from 'rxjs';
import { Store } from '@ngrx/store';

import { AUCTIONS_LIVE, AuctionService, AuctionData, AuctionBidEvent } from '@/services/auction.service';
import { Web3Service } from '@/services/web3.service';
import { SpriteService } from '@/services/sprite.service';
import { TimerComponent } from '@/components/auction/timer/timer.component';
import { BidEggPartsPipe, BidWordPipe } from '@/pipes/bid-word.pipe';
import { auctionPoll } from '@/utils/visible-interval';

import { GlobalState } from '@/models/global-state';
import * as appStateSelectors from '@/state/selectors/app-state.selectors';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { KeepInViewDirective } from '@/directives/keep-in-view.directive';

/**
 * The live auction, inline in a collection page's splash band.
 *
 * The /auction page is the full house — history, pool, buy-now, settle. This is the
 * one thing a visitor on the collection page actually wants: what is up right now,
 * what it stands at, how long is left, and a box to bid in without leaving.
 *
 * It renders ONLY when the live auction's item belongs to `slug`, so the strip can sit
 * on any collection page and simply stay invisible when that collection is not the one
 * currently under the hammer.
 *
 * Bidding goes through AuctionService.createBid — the identical call the auction page
 * makes — so there is one contract path to reason about, not two.
 */
@Component({
  standalone: true,
  imports: [RouterModule, FormsModule, TimerComponent, BidWordPipe, BidEggPartsPipe, KeepInViewDirective],
  // AuctionService is deliberately NOT providedIn:'root' — the auction page supplies its
  // own instance. Without this the injector has nothing to resolve, inject() throws during
  // construction, and the failure takes the whole collection page down with it.
  providers: [AuctionService],
  selector: 'app-auction-strip',
  templateUrl: './auction-strip.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./auction-strip.component.scss'],
})
export class AuctionStripComponent implements OnInit, OnDestroy {
  private readonly prefs = inject(PhunkPreferencesService);

  /** Interface strings in the current language (see i18n/ui.en.ts). */
  t(key: string, params?: Record<string, string | number>): string {
    return this.prefs.t(key, params);
  }


  /** Only show while the live item belongs to this collection. */
  slug = input.required<string>();

  private readonly auctionSvc = inject(AuctionService);
  private readonly spriteSvc = inject(SpriteService);
  private readonly store = inject(Store<GlobalState>);
  /** signed in (wallet connected): only then do the near-the-end fast reads run */
  private readonly signedIn = toSignal(this.store.select(appStateSelectors.selectConnected), { initialValue: false });
  readonly web3Svc = inject(Web3Service);

  readonly connected$ = this.store.select(appStateSelectors.selectConnected);

  auction = signal<AuctionData | null>(null);
  image = signal<string>('');
  tokenId = signal<number>(0);
  itemSlug = signal<string>('');
  minIncrement = signal<number>(10);
  reserveEth = signal<string>('0');

  bid = signal<string | number>('');
  pending = signal<boolean>(false);
  error = signal<string>('');
  txHash = signal<string>('');
  ended = signal<boolean>(false);

  bids = signal<AuctionBidEvent[]>([]);
  bidsOpen = signal<boolean>(false);

  /** True once a read has fully succeeded; keeps a failed refresh from blanking the bar. */
  private loaded = signal<boolean>(false);

  private stopPoll?: () => void;

  /** The strip is for THIS collection's live item only. */
  visible = computed<boolean>(() => {
    const a = this.auction();
    return !!a && !a.settled && a.startTime > 0 && this.itemSlug() === this.slug();
  });

  currentEth = computed<string>(() => {
    const a = this.auction();
    return a && a.amount > 0n ? formatEther(a.amount) : '';
  });

  hasBids = computed<boolean>(() => {
    const a = this.auction();
    return !!a && a.amount > 0n;
  });

  /**
   * What the contract will actually accept next: the reserve while nobody has bid,
   * otherwise the standing bid plus the minimum increment. Rounded UP at 6 decimals —
   * rounding down would produce a number the contract rejects, which is the whole
   * reason this is computed rather than guessed at in the template.
   */
  minNextEth = computed<string>(() => {
    const a = this.auction();
    if (!a || a.amount === 0n) return this.reserveEth();
    const next = (a.amount * BigInt(100 + this.minIncrement()) + 99n) / 100n;
    return formatEther(next);
  });

  endTimeMs = computed<number>(() => (this.auction()?.endTime ?? 0) * 1000);

  async ngOnInit() {
    // crawlers don't get the strip (or its reads), and between auctions nobody does
    if (IS_BOT || !AUCTIONS_LIVE) return;
    await this.load();
    // nothing up for auction (the last one settled): one read was enough, no poll. A new
    // auction shows on the next page load.
    // (a failed read isn't that: it keeps the poll, which retries)
    if (this.auction()?.settled) return;
    // The auction page owns the heavy refresh; here a slow poll is enough to keep the price
    // honest without adding RPC load to every collection-page visit: every 60 s, tightening to
    // 10 s in the last 5 minutes. Paused while the tab is hidden, refreshed on return.
    this.stopPoll = auctionPoll(() => this.load(), () => this.endTimeMs(), () => !!this.signedIn());
  }

  ngOnDestroy() {
    this.stopPoll?.();
  }

  /**
   * The shared timer emits `{left}` every second, not a one-shot ended signal, so this
   * fires ~once a second for the life of the auction. Act only on the transition to
   * zero, and only once — without the `ended()` guard the hand-off would re-enter
   * load() on every tick after the clock runs out.
   */
  onTimer(event: { left: number }) {
    if (event?.left > 0 || this.ended()) return;
    this.ended.set(true);
    this.load();
  }

  toggleBids() {
    this.bidsOpen.update((v) => !v);
  }

  /** `0x1234…abcd` — the full address would blow the row's width open. */
  shortAddr(a: string): string {
    return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '';
  }

  bidEth(v: bigint): string {
    return formatEther(v);
  }

  /**
   * Refresh, atomically.
   *
   * Everything is gathered into locals and committed only once the whole read has
   * succeeded. That matters because this runs on a 30s poll: a half-applied update would
   * briefly pair a new auction with the previous item's art, and — worse — clearing state
   * inside the catch would make a live bar VANISH on one dropped request and come back
   * 30 seconds later. A refresh that fails leaves the last good values on screen; only a
   * first load that never succeeded leaves the strip hidden.
   */
  private async load() {
    try {
      // Shared with the menu's auction card, so having both open doesn't double the reads.
      // Per-item reserve wins over the house default when one is set. Bids come from the
      // indexer, newest first; the list is height-capped in CSS, so the panel scrolls.
      const { auction, reservePrice, minBidIncrement, eth, itemReserve, bids } = await this.auctionSvc.getLiveSnapshot();
      if (!eth) throw new Error('auction item not indexed yet');
      const image = await this.spriteSvc.url(eth.sha);

      this.auction.set(auction);
      this.minIncrement.set(minBidIncrement);
      this.ended.set(auction.endTime * 1000 < Date.now());
      this.itemSlug.set(eth.slug);
      this.tokenId.set(eth.tokenId);
      this.image.set(image);
      this.reserveEth.set(formatEther(itemReserve > 0n ? itemReserve : reservePrice));
      this.bids.set(bids);
      this.loaded.set(true);
    } catch {
      // A collection page must never break because the auction house is unreachable —
      // but it must not flicker either. Hide only if there has never been a good read.
      if (!this.loaded()) this.itemSlug.set('');
    }
  }

  async placeBid() {
    const connected = await firstValueFrom(this.connected$);
    if (!connected) { this.web3Svc.connect(); return; }

    // A number input hands ngModel a number once the user types, not a string; coerce before
    // trimming, or the call throws here and the wallet is never asked to sign.
    const value = String(this.bid() ?? '').trim();
    if (!value || Number(value) <= 0) { this.error.set(this.t('auctionEnterBid')); return; }
    if (Number(value) < Number(this.minNextEth())) {
      this.error.set(this.t('stripMinBidIs', { min: this.minNextEth() }));
      return;
    }

    this.error.set('');
    this.pending.set(true);
    try {
      const hash = await this.auctionSvc.createBid(value);
      if (hash) {
        this.txHash.set(hash);
        await this.web3Svc.pollReceipt(hash);
        this.txHash.set('');
        this.bid.set('');
        this.auctionSvc.dropLiveSnapshot();   // show the new bid now, not after the shared TTL
        await this.load();
      }
    } catch (err: any) {
      this.error.set(err?.shortMessage || err?.message || this.t('auctionBidFailed'));
    } finally {
      this.pending.set(false);
    }
  }
}
