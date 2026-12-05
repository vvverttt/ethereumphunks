import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';

import { GlobalState, Notification } from '@/models/global-state';
import { Listing, Phunk } from '@/models/db';
import { ERC721C_CONTRACT_SETS } from '@/constants/erc721c';

import { Web3Service } from '@/services/web3.service';
import { UtilService } from '@/services/util.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { upsertNotification } from '@/state/actions/notification.actions';
import * as appStateSelectors from '@/state/selectors/app-state.selectors';

/** What the cart keeps of an item: enough to show it and to buy it (prices are re-checked on-chain). */
export interface CartItem {
  hashId: string;
  sha: string;
  slug: string;
  tokenId: number | null;
  owner: string | null;
  prevOwner: string | null;
  isEscrowed: boolean;
  listing: Listing;
  name: string;
  addedAt: number;
}

const KEY = 'qp_cart_v1';
const MAX_ITEMS = 50;

/**
 * Shopping cart for listings across every collection and market.
 *
 * Checkout buys everything in as few transactions as possible: all QuantumPhunks-market items
 * (cryptophunksv67, Phunkmas…) in one buyPhunkBatch, and the ethscription items in one batch buy
 * per market contract. Each price is read from the contract first; anything no longer for sale,
 * re-priced or dead is skipped (and stays in the cart, marked, so the buyer sees why).
 */
@Injectable({ providedIn: 'root' })
export class CartService {
  private readonly store = inject(Store<GlobalState>);
  private readonly web3Svc = inject(Web3Service);
  private readonly utilSvc = inject(UtilService);
  private readonly prefs = inject(PhunkPreferencesService);

  /** The cart is for signed-in buyers only: nothing shows or can be added until a wallet is connected. */
  readonly connected = toSignal(this.store.select(appStateSelectors.selectConnected), { initialValue: false });

  readonly items = signal<CartItem[]>(this.load());
  readonly open = signal(false);
  readonly busy = signal(false);
  /** hashIds checkout found unbuyable, with the reason (shown on the item in the cart). */
  readonly problems = signal<Record<string, string>>({});

  readonly count = computed(() => this.items().length);
  /** Both kinds in the cart: checkout takes two wallet confirmations (ERC-721 first, then the ethscriptions). */
  readonly mixed = computed(() => {
    const list = this.items();
    return list.some((i) => ERC721C_CONTRACT_SETS[i.slug]) && list.some((i) => !ERC721C_CONTRACT_SETS[i.slug]);
  });
  readonly totalWei = computed(() => this.items().reduce((n, i) => n + BigInt(i.listing?.minValue || 0), 0n));

  constructor() {
    effect(() => {
      const list = this.items();
      try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* private mode: cart lasts this visit */ }
    });
  }

  private load(): CartItem[] {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((i) => i?.hashId && i?.listing?.minValue).slice(0, MAX_ITEMS) : [];
    } catch { return []; }
  }

  private t(key: string): string { return this.prefs.t(key); }

  has(hashId: string | null | undefined): boolean {
    return !!hashId && this.items().some((i) => i.hashId === hashId);
  }

  /** Only real market listings go in the cart (not auction-house buy-now items). */
  canAdd(phunk: Phunk | null | undefined): boolean {
    // a real market listing has a price (the listings page data doesn't always carry `listed`)
    return !!this.connected() && !!phunk?.hashId && !!phunk.listing?.minValue && phunk.listing?.listed !== false;
  }

  add(phunk: Phunk, name: string | null = ''): void {
    if (!this.canAdd(phunk) || this.has(phunk.hashId)) return;
    if (this.items().length >= MAX_ITEMS) return;
    const item: CartItem = {
      hashId: phunk.hashId,
      sha: phunk.sha,
      slug: phunk.slug || '',
      tokenId: phunk.tokenId ?? null,
      owner: phunk.owner ?? null,
      prevOwner: phunk.prevOwner ?? null,
      isEscrowed: !!phunk.isEscrowed,
      listing: { ...phunk.listing! },
      name: name || phunk.collection?.singleName || phunk.collection?.name || '',
      addedAt: Date.now(),
    };
    this.items.update((list) => [...list, item]);
  }

  remove(hashId: string): void {
    this.items.update((list) => list.filter((i) => i.hashId !== hashId));
    this.problems.update((p) => { const n = { ...p }; delete n[hashId]; return n; });
  }

  toggle(phunk: Phunk, name: string | null = ''): void {
    if (this.has(phunk.hashId)) this.remove(phunk.hashId);
    else this.add(phunk, name);
  }

  clear(): void { this.items.set([]); this.problems.set({}); }

  // ── Checkout ──────────────────────────────────────────────────────────────

  async checkout(): Promise<void> {
    if (this.busy() || !this.items().length) return;
    this.busy.set(true);
    this.problems.set({});
    try {
      const all = this.items();
      const qp = all.filter((i) => ERC721C_CONTRACT_SETS[i.slug]);
      const eths = all.filter((i) => !ERC721C_CONTRACT_SETS[i.slug]);

      // QuantumPhunks market: every ERC-721 collection it trades, one transaction per market contract
      const byQpMarket = new Map<string, CartItem[]>();
      for (const i of qp) {
        const m = ERC721C_CONTRACT_SETS[i.slug].marketplace.toLowerCase();
        byQpMarket.set(m, [...(byQpMarket.get(m) || []), i]);
      }
      for (const [market, items] of byQpMarket) await this.buyQp(market, items);

      // Ethscription markets: one batch buy per market contract the items sit in
      const byMarket = new Map<string, CartItem[]>();
      for (const i of eths) {
        const m = this.web3Svc.resolveMarketAddress({ owner: i.owner || undefined, slug: i.slug }).toLowerCase();
        byMarket.set(m, [...(byMarket.get(m) || []), i]);
      }
      for (const [market, items] of byMarket) await this.buyEths(market, items);
    } finally {
      this.busy.set(false);
    }
  }

  private note(items: CartItem[], prefix: string): Notification {
    const hashIds = items.map((i) => i.hashId);
    return {
      id: this.utilSvc.createIdFromString(prefix + hashIds.map((h) => h.slice(2, 10)).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'buyPhunk',
      hashId: hashIds[0],
      hashIds,
      isBatch: hashIds.length > 1,
    } as Notification;
  }

  private flag(hashIds: string[], reason: string): void {
    this.problems.update((p) => { const n = { ...p }; for (const h of hashIds) n[h] = reason; return n; });
  }

  /** QuantumPhunks market: read each live price, skip what can't be bought, buy the rest at once. */
  private async buyQp(market: string, items: CartItem[]): Promise<void> {
    let notification = this.note(items, 'cartQp');
    try {
      if (!(await this.web3Svc.qpSupportsBatchBuy(market))) throw new Error(this.t('marketSweepSoon'));
      const collections: string[] = [], tokenIds: number[] = [], maxPrices: string[] = [], buying: CartItem[] = [];
      let total = 0n;
      // every item's offer and liveness in one multicall: a single RPC request for the whole cart
      const pairs = items.map((i) => ({ nft: ERC721C_CONTRACT_SETS[i.slug].nft, tokenId: Math.abs(i.tokenId ?? 0) }));
      const reads = await this.web3Svc.qpOffersLive(market, pairs);
      for (const [n, i] of items.entries()) {
        const set = ERC721C_CONTRACT_SETS[i.slug];
        const tokenId = pairs[n].tokenId;
        const offer = reads[n];
        if (!offer?.isForSale) { this.flag([i.hashId], this.t('cartGone')); continue; }
        if (!offer.live) { this.flag([i.hashId], this.t('gridDeadListing')); continue; }
        if (offer.minValue.toString() !== String(i.listing.minValue)) { this.flag([i.hashId], this.t('cartRepriced')); continue; }
        collections.push(set.nft); tokenIds.push(tokenId); maxPrices.push(offer.minValue.toString());
        total += offer.minValue; buying.push(i);
      }
      if (!buying.length) return;
      notification = this.note(buying, 'cartQp');
      this.store.dispatch(upsertNotification({ notification }));
      const hash = await this.web3Svc.qpBatchBuy(market, collections, tokenIds, maxPrices, total.toString());
      if (!hash) throw new Error(this.t('txFailed'));
      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));
      const receipt = await this.web3Svc.pollReceipt(hash);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      this.store.dispatch(upsertNotification({ notification }));
      buying.forEach((i) => this.remove(i.hashId));
    } catch (err) {
      notification = { ...notification, type: 'error', detail: err };
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  /** Ethscription market: batchBuyPhunks re-checks every price on-chain and skips anything changed. */
  private async buyEths(market: string, items: CartItem[]): Promise<void> {
    let notification = this.note(items, 'cartEths');
    try {
      const all = items.map((i) => ({
        hashId: i.hashId, sha: i.sha, slug: i.slug, tokenId: i.tokenId, owner: i.owner, prevOwner: i.prevOwner,
        isEscrowed: i.isEscrowed, listing: i.listing,
      })) as unknown as Phunk[];
      // the same checks batchBuyPhunks makes, run first so we know exactly which items it will buy:
      // still in escrow, still listed by the same seller, at the price the buyer saw
      const chain = await this.web3Svc.fetchMultipleEscrowAndListing(all, market);
      const phunks: Phunk[] = [];
      for (const p of all) {
        const e = chain?.[p.hashId];
        const listed = e?.[0], seller = String(e?.[2] || '').toLowerCase();
        const price = e?.[3] !== undefined ? BigInt(e[3]) : null;
        if (!e || !listed || !e.stored || seller !== String(p.prevOwner || '').toLowerCase()) { this.flag([p.hashId], this.t('cartGone')); continue; }
        if (price !== null && price !== BigInt(p.listing!.minValue)) { this.flag([p.hashId], this.t('cartRepriced')); continue; }
        phunks.push(p);
      }
      if (!phunks.length) return;
      items = items.filter((i) => phunks.some((p) => p.hashId === i.hashId));
      notification = this.note(items, 'cartEths');
      this.store.dispatch(upsertNotification({ notification }));
      const hash = await this.web3Svc.batchBuyPhunks(phunks, market);
      if (!hash) throw new Error(this.t('marketNoLongerForSale'));
      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));
      const receipt = await this.web3Svc.pollReceipt(hash);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      this.store.dispatch(upsertNotification({ notification }));
      items.forEach((i) => this.remove(i.hashId));
    } catch (err) {
      notification = { ...notification, type: 'error', detail: err };
      this.store.dispatch(upsertNotification({ notification }));
    }
  }
}
