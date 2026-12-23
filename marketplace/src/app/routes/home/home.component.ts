import { ChangeDetectionStrategy, Component, ElementRef, Injector, OnDestroy, OnInit, afterNextRender, computed, effect, inject, signal, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import { DecimalPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { formatEther, parseEther } from 'viem';
import { firstValueFrom } from 'rxjs';

import { GlobalState } from '@/models/global-state';
import { Collection } from '@/models/data.state';
import { DataService } from '@/services/data.service';
import { Auction721Service } from '@/services/auction721.service';
import { Web3Service } from '@/services/web3.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { ThemeService } from '@/services/theme.service';
import { supabase } from '@/services/supabase';
import { PhunkImageComponent } from '@/components/phunk-image/phunk-image.component';
import { CollectionMapComponent } from '@/components/collection-map/collection-map.component';
import { tokenNumber } from '@/pipes/token-number.pipe';
import { isErc721c, slugFromContract } from '@/constants/erc721c';
import { selectCollections, selectDisplayUsd } from '@/state/selectors/data-state.selectors';
import * as appStateSelectors from '@/state/selectors/app-state.selectors';
import { IS_BOT } from '@/utils/is-bot';
import { auctionPeriodMs } from '@/utils/visible-interval';


/** One market event with its piece joined on: what the feed, top sales and the sales row draw. */
interface MarketEvent {
  key: string;
  type: string;
  hashId: string;
  value: number;          // Ξ
  at: number;             // ms
  from: string | null;
  to: string | null;
  sha: string | null;
  slug: string;
  tokenId: number | null;
}

interface Row {
  c: Collection & { label: string };
  floor: number | null;
  volume: number;
  sales: number;
  supply: number | null;
}

type Period = '24h' | '7d' | '30d' | 'all';
const PERIOD_MS: Record<Exclude<Period, 'all'>, number> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5 };

const SALE_TYPES = ['PhunkBought', 'BidAccepted', 'AuctionSettled'];
const FEED_TYPES = [...SALE_TYPES, 'PhunkOffered', 'BidEntered'];

/** never shown on the site (see the collections list): the old fork slugs and the superseded Quantum re-issues */
const ALWAYS_HIDDEN = new Set(['ethereumphunks', 'etherphunks', 'quantummissingphunksv67', 'quantumdystophunkzv67']);

/** the CryptoPhunksV67 numbering order every collection list follows */
const ORDER = ['ethsrocks', 'cryptophunksv67', 'missing-phunks', 'dysto-phunks', 'phikings', 'phunklloween', 'phunksmas'];

/** English labels; another language can add these keys to its table and t() picks them up */
const EN: Record<string, string> = {
  homeCollections: 'Collections',
  homeCollection: 'Collection',
  homeFloor: 'Floor',
  homeVolume: 'Volume',
  homeTotalVolume: 'Volume',
  homeSupply: 'Supply',
  homeSales: 'sales',
  homeSale: 'sale',
  homeLive: 'Live',
  homeAllMap: 'CryptoPhunksV67',
  homePieces: 'pieces',
  homeYourBid: 'Place a bid',
  homeBidWallet: 'Confirm in your wallet…',
  homeBidPending: 'Bid sent, waiting for the block…',
  homeBidDone: 'Bid placed. You are the top bidder.',
  homeBidTooLow: 'The lowest bid now is {min} ETH',
  homeBidMoved: 'The auction just moved on: open it to bid',
  homeLiveAuction: 'Live auction',
  homeBidsLabel: 'Bids',
  homeTimeLeft: 'Time left',
  homeAuctions: 'Auctions',
  homeRecentSales: 'Recent sales',
  homeCurrentBid: 'Current bid',
  homeEnds: 'Ends',
  homeBids: 'bids',
  homeBid: 'bid',
  homeSold: 'Sold',
  homeNothingYet: 'Nothing here yet',
  homeNoSale: 'No sale',
  homeWinningBid: 'Winning bid',
  homeWinner: 'Winner',
  homeEnded: 'Ended',
  homeListView: 'List view',
  homeGridView: 'Grid view',
  evPhunkBought: 'Sold',
  evBidAccepted: 'Bid taken',
  evAuctionSettled: 'Won',
  evPhunkOffered: 'Listed',
  evBidEntered: 'Bid',
  evAuctionBid: 'Auction bid',
};

/**
 * The home page: every collection at a glance. A strip of featured collections, the collections
 * table (floor, total volume, supply) beside a live market feed,
 * the open auction, and the newest sales. Reads only small joined rows from Supabase, once per
 * visit, plus one refresh of the feed a minute while the tab is visible.
 */
@Component({
  selector: 'app-home',
  standalone: true,
  imports: [RouterLink, DecimalPipe, PhunkImageComponent, CollectionMapComponent],
  templateUrl: './home.component.html',
  styleUrl: './home.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HomeComponent implements OnInit, OnDestroy {
  private readonly store = inject<Store<GlobalState>>(Store);
  private readonly dataSvc = inject(DataService);
  private readonly a721 = inject(Auction721Service);
  private readonly web3Svc = inject(Web3Service);
  private readonly prefs = inject(PhunkPreferencesService);
  private readonly themeSvc = inject(ThemeService);
  private readonly router = inject(Router);
  private homeAlive = true;
  // The home page always wears the QuantumPhunks blue. Pages left a moment ago (the auction house
  // finishing its load, a collection's late effect) can still repaint after we arrive; put the blue
  // back whenever that happens while home is the page on screen (not mid-navigation away).
  private readonly keepBlue = effect(() => {
    const slug = this.themeSvc.themeSlug();
    if (!this.homeAlive || slug === 'cryptophunksv67') return;
    if (this.router.getCurrentNavigation() || this.router.url.split(/[?#]/)[0] !== '/') return;
    this.themeSvc.setActiveCollection('cryptophunksv67');
  });
  private readonly injector = inject(Injector);

  readonly isErc721c = isErc721c;

  view = signal<'list' | 'grid'>('list');
  readonly periods: Period[] = ['24h', '7d', '30d', 'all'];
  /** what the Volume column covers; all time to start */
  period = signal<Period>('all');
  /** the market's sales of the last 30 days (the 24h / 7d / 30d volumes are cut from it, with the auction
   *  house's wins). Read only once someone picks a period other than ALL, so most visits never load it */
  private monthSales = signal<MarketEvent[]>([]);
  private monthLoading = false;

  private allCollections = toSignal(this.store.select(selectCollections), { initialValue: [] as Collection[] });
  private config = toSignal(this.store.select(appStateSelectors.selectConfig));
  usd = toSignal(this.store.select(selectDisplayUsd));
  private signedIn = toSignal(this.store.select(appStateSelectors.selectConnected), { initialValue: false });

  floors = signal<Record<string, number>>({});
  private allTime = signal<Record<string, { n: number; volume: number; top: number | null }>>({});
  /** every ERC-721 auction win (slug, amount, when), for the per-period volume (the all-time stats already count them).
   *  One read of the auction table feeds this, the feed, recent sales and past auctions */
  private auctionSold = signal<{ slug: string; value: number; at: number }[]>([]);
  /** the latest auction wins and auction bids, with pictures, for the feed and recent sales */
  private auctionWins = signal<MarketEvent[]>([]);
  private marketFeed = signal<MarketEvent[]>([]);
  private marketSales = signal<MarketEvent[]>([]);
  /** the Live panel: market activity and auction wins (the running auction sits on top of it, its bids don't) */
  feed = computed(() => this.newestFirst([...this.marketFeed(), ...this.auctionWins()], 40));
  recentSales = computed(() => this.newestFirst([...this.marketSales(), ...this.auctionWins()], 24));
  auction = signal<{ sha: string | null; slug: string | null; tokenId: number; name: string; top: string; bids: number; end: number } | null>(null);
  now = signal(Date.now());
  /** a second-by-second clock, only for the live auction's countdown */
  private clock = signal(Date.now());
  private secTick?: ReturnType<typeof setInterval>;

  featuredTrack = viewChild<ElementRef<HTMLElement>>('featuredTrack');

  /** where the rotating strip starts: bumped by one each turn, so the first card moves to the end */
  private featStart = signal(0);
  featPaused = false;
  /** when a finger last touched the strip (phone, iPad): it waits a few seconds after that, then slides on */
  featTouchedAt = 0;
  featTouch() { this.featTouchedAt = Date.now(); }
  /** a mouse over the strip pauses it. Only a real mouse: an iPhone fakes mouseenter on a tap and never
   *  sends mouseleave, which would stop the strip for good */
  featHover(on: boolean) { if (!on || matchMedia('(hover: hover)').matches) this.featPaused = on; }
  private featTimer?: ReturnType<typeof setInterval>;

  private hidden = computed(() => new Set([...ALWAYS_HIDDEN, ...(this.config()?.hiddenSlugs || [])]));

  collections = computed(() => {
    const hidden = this.hidden();
    const rank = (slug: string) => { const i = ORDER.indexOf(slug); return i < 0 ? ORDER.length : i; };
    return (this.allCollections() || [])
      .filter((c) => !hidden.has(c.slug) && !c.hidden)
      .sort((a, b) => rank(a.slug) - rank(b.slug))
      .map((c) => ({ ...c, label: c.shortName || c.name }));
  });

  /** the collections in the strip's current order */
  featured = computed(() => {
    const c = this.collections();
    const k = c.length ? this.featStart() % c.length : 0;
    return [...c.slice(k), ...c.slice(0, k)];
  });

    private bySlug = computed(() => new Map(this.collections().map((c) => [c.slug, c])));

  /** the table: one row per collection, highest floor first, then in numbering order */
  rows = computed<Row[]>(() => {
    const floors = this.floors(), stats = this.allTime();
    const p = this.period();
    const since = p === 'all' ? 0 : Date.now() - PERIOD_MS[p];
    const recent = p === 'all' ? [] : [...this.monthSales(), ...this.auctionSold()].filter((s) => s.at >= since);
    const order = new Map(this.collections().map((c, i) => [c.slug, i]));
    return this.collections()
      .map((c) => {
        if (p !== 'all') {
          const mine = recent.filter((s) => s.slug === c.slug);
          return { c, floor: floors[c.slug] ?? null, volume: mine.reduce((v, s) => v + s.value, 0),
            sales: mine.length, supply: c.supply ?? null };
        }
        // the all-time stats already hold the ERC-721 auction wins (DataService.readSalesStats adds them)
        return { c, floor: floors[c.slug] ?? null,
          volume: stats[c.slug]?.volume ?? 0, sales: stats[c.slug]?.n ?? 0, supply: c.supply ?? null };
      })
      // highest floor first; collections with nothing listed after them, in numbering order
      .sort((a, b) => (b.floor ?? -1) - (a.floor ?? -1) || order.get(a.c.slug)! - order.get(b.c.slug)!);
  });

  private poll?: ReturnType<typeof setTimeout>;
  private tick?: ReturnType<typeof setInterval>;

  t(key: string, params?: Record<string, string | number>): string {
    const out = this.prefs.t(key, params);
    if (out !== key) return out;
    let en = EN[key] ?? key;
    if (params) for (const [k, v] of Object.entries(params)) en = en.split(`{${k}}`).join(String(v));
    return en;
  }

  async ngOnInit() {
    // the home page wears the QuantumPhunks blue (#67cdff on #0c141a): / has no slug, so without
    // this it would keep whatever collection was open last, or the default lime
    this.themeSvc.setActiveCollection('cryptophunksv67');
    // the countdown is worked out here from the end time: no request. When it reaches zero the card
    // leaves, and the auction table is read once so the piece moves into the ended ones
    this.tick = setInterval(() => {
      this.now.set(Date.now());
      const a = this.auction();
      if (a && a.end <= Date.now()) { this.auction.set(null); void this.readAuctionHouse().catch(() => {}); }
    }, 30_000);
    this.secTick = setInterval(() => { if (this.auction()) this.clock.set(Date.now()); }, 1000);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.featTimer = setInterval(() => this.rotateFeatured(), 3500);
    }
    void this.readAllMap();
    if (IS_BOT) return;
    // independent reads: one failing (or slow) never holds up the rest
    void this.dataSvc.fetchFloorStats().then((f) => this.floors.set(f.floors)).catch(() => {});
    void this.dataSvc.fetchSalesStats().then((s) => this.allTime.set(s)).catch(() => {});
    void this.readEvents(SALE_TYPES, null, 24).then((s) => this.marketSales.set(s)).catch(() => {});
    void this.refreshFeed();
    this.schedulePoll();
  }

  ngOnDestroy() {
    this.homeAlive = false;
    if (this.poll) clearTimeout(this.poll);
    if (this.tick) clearInterval(this.tick);
    if (this.featTimer) clearInterval(this.featTimer);
    if (this.secTick) clearInterval(this.secTick);
  }

  /** How often the feed and the live auction are re-read (auctionPeriodMs): signed in, every minute in an
   *  auction's last 15 minutes; otherwise every 10 minutes; never while the tab is hidden */
  private schedulePoll() {
    const a = this.auction();
    const left = a ? a.end - Date.now() : -Infinity;
    let wait = auctionPeriodMs(left, !!this.signedIn());
    // a quiet wait never sleeps past the moment the last 15 minutes begin
    if (wait > 60_000 && this.signedIn() && left > 15 * 60_000) wait = Math.max(60_000, Math.min(wait, left - 15 * 60_000));
    if (wait < 60_000) wait = 60_000; // the feed itself never needs more than once a minute
    this.poll = setTimeout(async () => {
      if (document.visibilityState === 'visible') await this.refreshFeed();
      this.schedulePoll();
    }, wait);
  }

  /** the feed's two sources: market events and the auction house (re-read every minute while visible) */
  private async refreshFeed() {
    await Promise.all([
      this.readEvents(FEED_TYPES, null, 40).then((e) => this.marketFeed.set(e)).catch(() => {}),
      this.readAuctionHouse().catch(() => {}),
    ]);
  }

  /** the period switch: the 30-day sales load the first time it leaves ALL */
  setPeriod(p: Period) {
    this.period.set(p);
    if (p === 'all' || this.monthLoading || IS_BOT) return;
    this.monthLoading = true;
    const since = new Date(Date.now() - PERIOD_MS['30d']).toISOString();
    this.readEvents(SALE_TYPES, since, 1000).then((s) => this.monthSales.set(s)).catch(() => { this.monthLoading = false; });
  }

  private newestFirst(rows: MarketEvent[], limit: number): MarketEvent[] {
    return [...rows].sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /** The whole ERC-721 auction house in two small reads (its auctions, and its latest bids) plus one
   *  picture lookup: every win's amount (volume), the latest wins and bids (feed, recent sales) and the
   *  ended auctions (past auctions) all come from here */
  private async readAuctionHouse() {
    const sfx = this.dataSvc.suffix;
    const [{ data, error }, { data: bidData }] = await Promise.all([
      supabase
        .from('auctions721' + sfx)
        .select('auctionId,collection,tokenId,startTime,endTime,settled,outcome,winner,amount,settledTx,settledAt')
        .order('auctionId', { ascending: false })
        .limit(1000),
      supabase
        .from('auctionBids721' + sfx)
        .select('collection,tokenId,bidder,amount,txHash,logIndex,createdAt')
        .order('createdAt', { ascending: false })
        .limit(20),
    ]);
    if (error) throw error;
    const rows = ((data ?? []) as any[]).map((r) => ({ ...r, tokenId: Number(r.tokenId) }));
    const bids = (bidData ?? []) as any[];

    // the open auction's card (current bid, bid count): re-read only when a new bid on it shows up in the
    // bids just read, or when it is not on screen yet. A quiet minute costs nothing extra
    const open = rows[0] && !rows[0].settled && Date.parse(rows[0].endTime) > Date.now() ? rows[0] : null;
    if (open) {
      const onIt = bids.find((b) => String(b.collection).toLowerCase() === String(open.collection).toLowerCase()
        && Number(b.tokenId) === open.tokenId);
      const key = `${open.auctionId}|${onIt?.txHash ?? ''}`;
      if (key !== this.liveKey || !this.auction()) { this.liveKey = key; void this.readAuction(); }
    } else if (this.auction()) {
      this.auction.set(null);
    }
    const hidden = this.hidden();
    const sold = rows.filter((r) => r.settled && r.outcome === 'sold' && Number(r.amount || 0) > 0);

    // every win, for the volume column (all time and per period): no pictures needed
    this.auctionSold.set(sold.flatMap((r) => {
      const slug = slugFromContract(r.collection);
      return slug && !hidden.has(slug)
        ? [{ slug, value: Number(r.amount) / 1e18, at: Date.parse(r.settledAt || r.endTime) }] : [];
    }));

    // pictures, only for what is shown: the latest wins (the feed and recent sales)
    const latestWins = sold.filter((r) => r.settledAt).slice(0, 24);
    const pieces = await this.a721.pieces(latestWins
      .map((r) => ({ collection: String(r.collection), tokenId: Number(r.tokenId) })));
    const piece = (r: any) => pieces.get(`${String(r.collection).toLowerCase()}:${Number(r.tokenId)}`);

    this.auctionWins.set(latestWins.flatMap((r) => {
      const p = piece(r);
      if (!p?.slug || !p.hashId || hidden.has(p.slug)) return [];
      return [{ key: `${r.settledTx}|${p.hashId}|sale`, type: 'AuctionSettled', hashId: p.hashId, value: Number(r.amount) / 1e18,
        at: Date.parse(r.settledAt), from: null, to: r.winner ?? null, sha: p.sha, slug: p.slug, tokenId: p.tokenId } as MarketEvent];
    }));
  }

  private liveKey = '';

  /** the map of every collection (assets/maps/all.json): its size, and which part each position falls in */
  allMap = signal<{ cols: number; rows: number; total: number; parts: { n: number; links?: string[]; contract?: string }[] } | null>(null);
  /** a map position (1-based) to the piece's page: listed for the small collections, by number for v67 */
  readonly allMapLink = (n: number) => {
    let k = n - 1;
    for (const p of this.allMap()?.parts ?? []) {
      if (k < p.n) return p.links ? p.links[k] : p.contract ? ['/details', p.contract, k + 1] : null;
      k -= p.n;
    }
    return null;
  };
  private async readAllMap() {
    try {
      const j = await (await fetch('assets/maps/all.json')).json();
      this.allMap.set({ ...j, total: j.parts.reduce((a: number, p: any) => a + p.n, 0) });
    } catch { /* no map section */ }
  }

  // ------------------------------------------------------------------ bidding from the home page
  // The same calls as the /auction page: Auction721Service.live() for the piece and the lowest
  // allowed bid, createBid(collection, tokenId, value) to bid, then wait for the receipt.

  /** the lowest bid the contract takes right now (ETH), read once the bid box is used */
  minBid = signal('');
  bidState = signal<'' | 'wallet' | 'pending' | 'done' | 'error'>('');
  bidMsg = signal('');

  async loadMinBid() {
    if (this.minBid()) return;
    try { this.minBid.set(formatEther((await this.a721.live()).minNextBid)); } catch { /* shown on submit instead */ }
  }

  async placeBid(raw: string) {
    const a = this.auction();
    if (!a || this.bidState() === 'wallet' || this.bidState() === 'pending') return;
    if (!(await firstValueFrom(this.store.select(appStateSelectors.selectConnected)))) { this.web3Svc.connect(); return; }
    this.bidMsg.set('');
    try {
      const l = await this.a721.live();
      this.minBid.set(formatEther(l.minNextBid));
      // the card shows the indexer's view; bid only if the contract still has this piece up
      if (l.settled || l.tokenId !== a.tokenId || Date.now() / 1000 >= l.endTime) {
        this.bidState.set('error'); this.bidMsg.set(this.t('homeBidMoved')); return;
      }
      const value = String(raw || '').trim();
      if (!value || !(Number(value) > 0) || parseEther(value) < l.minNextBid) {
        this.bidState.set('error'); this.bidMsg.set(this.t('homeBidTooLow', { min: this.minBid() })); return;
      }
      this.bidState.set('wallet'); this.bidMsg.set(this.t('homeBidWallet'));
      const hash = await this.a721.createBid(l.collection, l.tokenId, value);
      this.bidState.set('pending'); this.bidMsg.set(this.t('homeBidPending'));
      await (this.web3Svc.l1DedicatedClient as any).waitForTransactionReceipt({ hash });
      this.bidState.set('done'); this.bidMsg.set(this.t('homeBidDone'));
      this.minBid.set('');
      await this.readAuction();
      void this.refreshFeed();
    } catch (e: any) {
      this.bidState.set('error');
      this.bidMsg.set(e?.shortMessage || e?.message || String(e));
    }
  }

  private async readAuction() {
    try {
      const snap: any = await this.a721.snapshot(0);
      if (!snap?.piece || !(snap.endTime * 1000 > Date.now())) return;
      this.auction.set({
        sha: snap.piece.sha, slug: snap.piece.slug, tokenId: snap.piece.tokenId,
        name: this.collectionName(snap.piece.slug ?? ""),
        top: snap.topBid ? formatEther(snap.topBid) : '0', bids: snap.bidCount, end: snap.endTime * 1000,
      });
    } catch { /* no auction section */ }
  }


  /** market events across every collection, newest first, with each piece's picture and collection */
  private async readEvents(types: string[], since: string | null, limit: number): Promise<MarketEvent[]> {
    const sfx = this.dataSvc.suffix;
    let q = supabase
      .from('events' + sfx)
      .select(`hashId,txHash,type,from,to,value,blockTimestamp,ethscriptions${sfx}!inner(slug,sha,tokenId)`)
      .in('type', types)
      .gt('value', 0)
      .order('blockTimestamp', { ascending: false })
      .limit(limit);
    if (since) q = q.gte('blockTimestamp', since);
    const { data, error } = await q;
    if (error) throw error;
    const hidden = this.hidden();
    const seen = new Set<string>();
    const out: MarketEvent[] = [];
    for (const r of (data ?? []) as any[]) {
      const es = r['ethscriptions' + sfx];
      if (!es?.slug || hidden.has(es.slug)) continue;
      // an auction that ended with no bidder isn't a sale
      if (r.type === 'AuctionSettled' && (!r.to || /^0x0{40}$/i.test(r.to))) continue;
      // one sale can log more than one event
      const key = `${r.txHash}|${r.hashId}|${SALE_TYPES.includes(r.type) ? 'sale' : r.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, type: r.type, hashId: r.hashId, value: Number(r.value) / 1e18, at: Date.parse(r.blockTimestamp),
        from: r.from ?? null, to: r.to ?? null, sha: es.sha ?? null, slug: es.slug, tokenId: es.tokenId ?? null });
    }
    return out;
  }

  // ---------------------------------------------------------------- template helpers

  name(e: { slug: string | null; tokenId: number | null }): string {
    const c = e.slug ? this.bySlug().get(e.slug) : undefined;
    return `${c?.singleName || c?.name || ''} #${tokenNumber(e.tokenId, e.slug)}`.trim();
  }

  num(e: { slug: string | null; tokenId: number | null }): string {
    return tokenNumber(e.tokenId, e.slug);
  }

  collectionName(slug: string): string {
    const c = this.bySlug().get(slug);
    return c?.shortName || c?.name || slug;
  }

  /** the background a collection's pieces are shown on everywhere else (its --phunk-bg: v67 #67cdff,
   *  Phunkmas #638596, the Ethscription collections the default lime), not this page's theme */
  tile(slug: string | null): string {
    const o = (slug && this.themeSvc.collectionOverrides[slug]) || {};
    return `rgb(${o['--phunk-bg'] || '195, 255, 0'})`;
  }

  isSale(type: string): boolean {
    return SALE_TYPES.includes(type);
  }

  eth(v: number | null | undefined): string {
    if (v == null) return '—';
    if (v === 0) return '0';
    if (v >= 100) return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
    if (v >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 3 });
    return String(Number(v.toPrecision(3)));
  }

  fiat(v: number | null | undefined): string {
    const usd = this.usd();
    if (v == null || !usd) return '';
    const d = v * usd;
    // big figures in short form ($11.2B, not $11,222,039,820), so they fit their column
    if (d >= 1e6) return '$' + d.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
    return '$' + d.toLocaleString('en-US', { maximumFractionDigits: d >= 100 ? 0 : 2 });
  }

  ago(at: number): string {
    const s = Math.max(0, (this.now() - at) / 1000);
    if (s < 3600) return Math.max(1, Math.floor(s / 60)) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    return Math.floor(s / 86400) + 'd';
  }

  short(a: string | null): string {
    return a ? a.slice(2, 5) : '···';
  }

  /** the live auction's time left as HH:MM:SS, like the /auction page */
  hms(end: number): string {
    const s = Math.max(0, Math.floor((end - this.clock()) / 1000));
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
  }

  left(end: number): string {
    const s = Math.max(0, Math.floor((end - this.now()) / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  }

  /** one turn of the strip: slide it one card left, then put the first card last and drop the slide
   *  once that order has rendered, so nothing jumps. Only when the cards don't all fit already. */
  private rotateFeatured() {
    const el = this.featuredTrack()?.nativeElement;
    const first = el?.firstElementChild as HTMLElement | null;
    const box = el?.parentElement;
    if (!el || !first || !box || this.featPaused || document.visibilityState !== 'visible') return;
    if (Date.now() - this.featTouchedAt < 6000) return;    // just swiped or touched: let it be for a moment
    if (el.scrollWidth <= box.clientWidth + 1) return;
    const step = first.offsetWidth + (parseFloat(getComputedStyle(el).columnGap) || 0);
    // touch screens: the strip is a snapping scroller, and moving a card to the end makes Safari re-snap
    // to it (the strip jumps, then stops). There it scrolls on by one card instead, and back to the start
    // after the last one
    if (getComputedStyle(box).overflowX !== 'hidden') {
      const end = box.scrollWidth - box.clientWidth;
      box.scrollTo({ left: box.scrollLeft >= end - 4 ? 0 : Math.min(end, box.scrollLeft + step), behavior: 'smooth' });
      return;
    }
    el.style.transition = 'transform .7s cubic-bezier(.65, 0, .35, 1)';
    el.style.transform = `translateX(-${step}px)`;
    setTimeout(() => {
      this.featStart.update((v) => v + 1);
      afterNextRender(() => {
        el.style.transition = 'none';
        el.style.transform = '';
      }, { injector: this.injector });
    }, 720);
  }

  scrollRow(el: HTMLElement | null | undefined, dir: 1 | -1) {
    if (el) el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: 'smooth' });
  }

  short0x(a: string): string {
    return a.slice(0, 6) + '…' + a.slice(-4);
  }
}
