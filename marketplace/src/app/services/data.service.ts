import { Inject, Injectable, effect, signal } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';

import { Store } from '@ngrx/store';

import { Web3Service } from '@/services/web3.service';
import { StorageService } from '@/services/storage.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';

import { EventType, GlobalConfig, GlobalState } from '@/models/global-state';
import { Event, Listing, Phunk } from '@/models/db';
import { Attribute } from '@/models/attributes';
import { MarketState } from '@/models/market.state';
import { CommentWithReplies } from '@/models/comment';
import { Collection } from '@/models/data.state';
import { AttributeItem } from '@/models/attributes';


import { Observable, of, from, combineLatest, forkJoin, firstValueFrom, EMPTY, merge, mergeMap, filter, share, catchError, debounceTime, distinctUntilChanged, expand, map, reduce, startWith, switchMap, take, tap, shareReplay, timeout } from 'rxjs';

import { environment } from 'src/environments/environment';
import { isErc721c, ERC721C_CONTRACTS } from '@/constants/erc721c';
import { supabase } from './supabase';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { IS_BOT } from '@/utils/is-bot';

/** a collection's sales on record: how many, their total in Ξ and the highest (null with none) */
export interface SalesStats { n: number; volume: number; top: number | null }

import { isAdminWallet } from '@/constants/admin-wallets';

import * as dataStateActions from '@/state/actions/data-state.actions';
import * as appStateActions from '@/state/actions/app-state.actions';
import * as dataStateSelectors from '@/state/selectors/data-state.selectors';

@Injectable({
  providedIn: 'root'
})
export class DataService {

  public suffix: string = environment.chainId === 1 ? '' : '_sepolia';
  staticUrl = environment.staticUrl;
  escrowAddress = environment.marketAddress;

  walletAddress$ = this.store.select(state => state.appState.walletAddress);

  private attributeCache = new Map<string, Observable<AttributeItem | null>>();
  rarityCache = new Map<string, Record<string, number>>();
  private phunkCache = new Map<string, { data: Observable<Phunk>; timestamp: number }>();
  private marketDataCache = new Map<string, { data: Observable<Phunk[]>; timestamp: number }>();
  private eventsCache = new Map<string, { data: Observable<Event[]>; timestamp: number }>();
  private readonly CACHE_TTL = 1_800_000; // 30 minutes

  constructor(
    @Inject(Web3Service) private web3Svc: Web3Service,
    private store: Store<GlobalState>,
    private http: HttpClient,
    private storageSvc: StorageService,
    private prefs: PhunkPreferencesService,
  ) {

    // ETH's price in every display currency, fetched once; the store's `usd` holds the price in
    // the current language's currency (USD, MXN, JPY, CNY, IDR) and follows a language switch.
    this.fetchEthRates().subscribe((rates) => this.ethRates.set(rates));
    effect(() => {
      const rate = this.ethRates()[this.prefs.currency()] ?? this.ethRates()['USD'] ?? 0;
      this.store.dispatch(dataStateActions.setUsd({ usd: rate }));
    });
  }

  /**
   * Sets up real-time listener for global config changes
   */
  fetchGlobalConfig(): Observable<GlobalConfig> {
    const initial$ = from(
      supabase.from('_global_config').select('*').eq('network', environment.chainId).limit(1)
    ).pipe(
      map(({ data }) => {
        const config = data?.[0];
        if (!config) return null;
        if (environment.standalone) {
          config.defaultCollection = environment.defaultCollection;
        }
        // Defaults for visibility toggles (backward compatible)
        if (config.showMutate === undefined) config.showMutate = true;
        if (config.showDevolve === undefined) config.showDevolve = true;
        if (config.showLottery === undefined) config.showLottery = true;
        if (config.showAuction === undefined) config.showAuction = true;
        if (config.showPhunkSwap === undefined) config.showPhunkSwap = true;
        if (config.hideUsd === undefined) config.hideUsd = false;
        // hiddenSlugs: stored inside collectionTraitFilters jsonb under __hiddenSlugs key
        // (avoids needing a separate DB column — collectionTraitFilters is a real existing column)
        if (!config.collectionTraitFilters) config.collectionTraitFilters = {};
        config.hiddenSlugs = Array.isArray(config.collectionTraitFilters.__hiddenSlugs)
          ? config.collectionTraitFilters.__hiddenSlugs
          : [];
        // Remove internal key so it doesn't bleed into trait filter logic
        delete config.collectionTraitFilters.__hiddenSlugs;

        // Admin preview — override all visibility to show everything
        return config;
      }),
    );

    // No realtime channel — config rarely changes, fetched on every page load
    return combineLatest([
      initial$,
      this.walletAddress$.pipe(startWith(null)),
    ]).pipe(
      map(([config, walletAddress]) => {
        if (!config) return null;
        // `forceAdminPreview` is set ONLY in the dev-* environment files, so this is
        // unreachable in any production build — see environment.dev-mainnet.ts.
        const devPreview = !!(environment as any).forceAdminPreview;
        if (devPreview || (localStorage.getItem('admin_preview') === 'true' && isAdminWallet(walletAddress))) {
          config.maintenance = false;
          config.showMutate = true;
          config.showDevolve = true;
          config.showLottery = true;
          config.showAuction = true;
          config.showPhunkSwap = true;
          config.hideUsd = false;
          config.hiddenSlugs = [];
        }
        return config;
      }),
      filter(config => !!config),
    );
  }

  /**
   * Sets up real-time listener for new blocks with polling fallback
   */
  /** the block the indexer has reached (0 on a failed read): read by the owner's status line only */
  async fetchIndexerBlock(): Promise<number> {
    const { data } = await supabase.from('blocks').select('blockNumber').eq('network', environment.chainId);
    return Number(data?.[0]?.blockNumber || 0);
  }

  /**
   * Fetches attributes for a collection
   * @param slug Collection slug
   */
  getAttributes(slug: string): Observable<AttributeItem | null> {
    if (!this.attributeCache.has(slug)) {
      const attributes$ = from(this.storageSvc.getItem<AttributeItem>(`${slug}__attributes`)).pipe(
        switchMap((res: AttributeItem | null) => {
          // The stored copy is keyed on environment.version, so it is read once per release and
          // then reused with no request at all. Traits only change with a release (a collection
          // added or re-edited, and the file ships in the bundle), so a version bump is what
          // refreshes them.
          return res ? of(res) : this.fetchAttributes(slug);
        }),
        tap((res) => {
          if (res && !this.rarityCache.has(slug)) this.buildRarityCache(slug, res);
        }),
        shareReplay({ bufferSize: 1, refCount: true })
      );
      this.attributeCache.set(slug, attributes$);
    }
    return this.attributeCache.get(slug)!;
  }

  /**
   * Fetches attributes for a collection from the static URL
   * @param slug Collection slug
   */
  /**
   * Storage filename for a collection's attributes.
   *
   * Normally `{slug}_attributes.json`. These two keep their pre-rename filenames:
   * the slugs became missing-phunks / dysto-phunks, but renaming the objects in
   * Storage needs a working service key (the one in indexer/.env is stale) and a
   * SQL rename of storage.objects moves only the metadata, not the bytes —
   * tried it, both files 404'd with NoSuchKey until rolled back.
   *
   * Delete these two entries once the files are re-uploaded under the new names.
   */
  private static readonly ATTRIBUTE_FILE_OVERRIDES: Record<string, string> = {
    'missing-phunks': 'og-missing-phunks',
    'dysto-phunks': 'og-dysto-phunks',
  };

  private attributesFileName(slug: string): string {
    return `${DataService.ATTRIBUTE_FILE_OVERRIDES[slug] ?? slug}_attributes.json`;
  }

  /** Re-reads a collection's attributes file past every cache (an item was missing from it). */
  refreshAttributes(slug: string): Observable<AttributeItem> {
    this.attributeCache.delete(slug);
    return this.fetchAttributes(slug);
  }

  fetchAttributes(slug: string): Observable<AttributeItem> {
    // cache: 'no-cache': the file keeps its name across releases and is served with max-age=3600,
    // so a plain GET right after a release could store last release's traits under the new version.
    const url = `${environment.staticUrl}/data/${this.attributesFileName(slug)}`;
    return from(fetch(url, { cache: 'no-cache' }).then(async (res) => {
      if (!res.ok) throw { status: res.status };
      return await res.json() as AttributeItem;
    })).pipe(
      switchMap((body) => from(this.cacheAttributes(slug, body))),
      tap((res: AttributeItem) => this.createFilters(slug, res)),
      // Traits are decoration; the collection must still render without them.
      // Without this, a missing or renamed attributes file errors the observable
      // and every consumer dies with it — fetchMarketData pipes through
      // addAttributes, so the grid, listings and sales sections all vanish and
      // the page looks broken rather than merely untagged.
      catchError((err) => {
        console.warn(`attributes unavailable for "${slug}" — rendering without traits`, err?.status ?? err);
        return of({} as AttributeItem);
      }),
    );
  }

  /**
   * Caches attributes for a collection
   * @param slug Collection slug
   * @param attributes Attributes
   */
  private async cacheAttributes(slug: string, attributes: AttributeItem) {
    return this.storageSvc.setItem<AttributeItem>(`${slug}__attributes`, attributes);
  }

  /**
   * Creates filters for a collection
   * @param slug Collection slug
   * @param attributes Attributes
   */
  private async createFilters(slug: string, attributes: AttributeItem) {
    // Create a map to store unique attribute keys and their possible values
    const attributeMap = new Map<string, Set<string>>();
    // Track which attributes are present in all items
    const attributeCount = new Map<string, number>();
    // Track frequency of each value for each attribute
    const valueFrequency = new Map<string, Map<string, number>>();
    const totalItems = Object.keys(attributes).length;

    // Iterate through all attributes for each item
    Object.values(attributes).forEach((item: Attribute[]) => {
      // Track which attributes are present in this item
      const presentAttributes = new Set<string>();

      item.forEach((attribute: Attribute) => {
        // Skip Description and Name attributes since they aren't used for filtering
        if (attribute.k === 'Description' || attribute.k === 'Name') return;

        // Initialize a new Set for this attribute key if it doesn't exist
        if (!attributeMap.has(attribute.k)) {
          attributeMap.set(attribute.k, new Set());
          valueFrequency.set(attribute.k, new Map<string, number>());
        }

        // Get the attribute values
        const value = attribute.v;
        // Handle both array and single string values
        if (Array.isArray(value)) {
          // Add each value from the array to the Set
          value.forEach(v => {
            attributeMap.get(attribute.k)?.add(v);
            const freqMap = valueFrequency.get(attribute.k)!;
            freqMap.set(v, (freqMap.get(v) || 0) + 1);
          });
        } else {
          // Add the single value to the Set
          attributeMap.get(attribute.k)?.add(value);
          const freqMap = valueFrequency.get(attribute.k)!;
          freqMap.set(value, (freqMap.get(value) || 0) + 1);
        }

        // Mark this attribute as present in this item
        presentAttributes.add(attribute.k);
      });

      // Update count for each attribute present in this item
      presentAttributes.forEach(attr => {
        attributeCount.set(attr, (attributeCount.get(attr) || 0) + 1);
      });
    });

    // Convert the Map of Sets into a plain object with arrays
    const attributeObject: { [key: string]: string[] } = {};
    attributeMap.forEach((values, key) => {
      // Sort values by frequency (most common first)
      const sortedValues = Array.from(values).sort((a, b) => {
        const freqA = valueFrequency.get(key)!.get(a) || 0;
        const freqB = valueFrequency.get(key)!.get(b) || 0;
        return freqB - freqA; // Sort in descending order of frequency
      });

      // Add "none" option if the attribute isn't present in all items
      if (attributeCount.get(key) !== totalItems) {
        sortedValues.unshift('none');
      }

      attributeObject[key] = sortedValues;
    });

    // Store the filters object in local storage and return it
    const stored = await this.storageSvc.setItem(`${slug}__filters`, attributeObject);
    return stored;
  }

  /**
   * Builds flat value→count map from attributes for TraitCountPipe lookups.
   * Called from getAttributes (covers both cache-hit and fetch paths).
   */
  private buildRarityCache(slug: string, attributes: AttributeItem): void {
    const flatRarity: Record<string, number> = {};
    Object.values(attributes).forEach((item: Attribute[]) => {
      item.forEach((attr: Attribute) => {
        if (attr.k === 'Description' || attr.k === 'Name') return;
        const values = Array.isArray(attr.v) ? attr.v : [attr.v];
        values.forEach(v => {
          const key = `${attr.k}:${v}`;
          flatRarity[key] = (flatRarity[key] || 0) + 1;
        });
      });
    });
    this.rarityCache.set(slug, flatRarity);
  }

  /**
   * Gets filters for a collection
   * @param slug Collection slug
   */
  async getFilters(slug: string): Promise<{ [key: string]: string[] } | null> {
    const stored = await this.storageSvc.getItem<{ [key: string]: string[] }>(`${slug}__filters`);
    return stored;
  }

  /**
   * Adds attributes to an array of Phunks
   * @param slug Collection slug
   * @param phunks Array of Phunks to add attributes to
   */
  addAttributes(slug: string | undefined, phunks: Phunk[]): Observable<Phunk[]> {
    if (!phunks.length) return of(phunks);
    if (!slug) return of(phunks);

    return this.getAttributes(slug).pipe(
      map((res: any) => {
        return phunks.map((item: Phunk) => {
          const originalAttributes = item.sha ? res[item.sha] : [];
          if (!originalAttributes) return item;

          const attributes = [...originalAttributes]?.sort((a: Attribute, b: Attribute) => {
            if (a.k === "Sex" || a.k === "Type") return -1;
            if (b.k === "Sex" || b.k === "Type") return 1;
            return 0;
          });

          return { ...item, attributes };
        });
      }),
    );
  }

  ////////////////////////////////////////////////////////
  // OWNED ///////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Fetches Phunks owned by an address
   * @param address Owner address
   * @param slug Collection slug
   */
  fetchOwned(
    address: string,
    slug: string,
  ): Observable<Phunk[]> {
    if (!address) return of([]);
    address = address.toLowerCase();

    const query = supabase.rpc(
      'fetch_ethscriptions_owned_with_listings_and_bids' + this.suffix,
      { address, collection_slug: slug, max_results: 10000 }
    );

    const fetch$ = from(query).pipe(
      map((res: any) => {
        // RPC now returns JSONB directly to bypass PostgREST 1000 row limit
        const data = res.data;
        return Array.isArray(data) ? data : [];
      }),
      map((res: any[]) => res.map((item: any) => {
        // Handle both old TABLE format and new JSONB format
        const phunk = item.ethscription?.phunk || item.phunk;
        const listing = item.ethscription?.listing || item.listing;
        const bid = item.ethscription?.bid || item.bid;

        return {
          ...phunk,
          listing: listing ? (Array.isArray(listing) ? listing[0] : listing) : null,
          bid: bid ? (Array.isArray(bid) ? bid[0] : bid) : null,
          isEscrowed:
            (phunk.owner === environment.marketAddress
              || (environment as any).oldMarketAddresses?.includes(phunk.owner))
            && phunk.prevOwner === address,
          isBridged:
            phunk.owner === environment.bridgeAddress
            && phunk.prevOwner === address,
          attributes: [],
        };
      })),
      switchMap((phunks: Phunk[]) => this.addAttributes(slug, phunks)),
    ) as Observable<Phunk[]>;

    return merge(
      fetch$,
      this.watchEthscriptionsBySlug(slug).pipe(
        switchMap(() => fetch$)
      )
    );
  }

  /**
   * Fetches missed events for an address from a specific block
   * @param address User address
   * @param fromBlock Starting block number
   */
  /** The Account Details bank machine's transaction log: the wallet's buys, sales (market sales
   *  and auction wins) and transfers in and out, newest first, with each piece's number and collection. One small
   *  read, made only when the log screen is opened. */
  async fetchWalletLog(address: string, limit = 40, offset = 0): Promise<Event[]> {
    address = address.toLowerCase();
    const { data } = await supabase
      .from('events' + this.suffix)
      .select(`*, ethscriptions${this.suffix}(tokenId,slug)`)
      .or(`from.eq.${address},to.eq.${address}`)
      // only the wallet's buys and sells (market buys, accepted bids, won auctions) and its auction
      // bids, each with a price
      .in('type', ['PhunkBought', 'BidAccepted', 'AuctionSettled', 'AuctionBid'])
      .gt('value', 0)
      .order('blockNumber', { ascending: false })
      .range(offset, offset + limit - 1);
    // a sale can log more than one row (an auction settling); show it once
    const seen = new Set<string>();
    return (data || []).filter((e: any) => !seen.has(e.txHash + e.hashId) && !!seen.add(e.txHash + e.hashId)).map((e: any) => {
      const c = e[`ethscriptions${this.suffix}`];
      return { ...e, tokenId: c?.tokenId ?? e.tokenId ?? null, slug: c?.slug ?? e.slug };
    });
  }

  fetchMissedEvents(address: string, fromBlock: number): Observable<Event[]> {
    address = address.toLowerCase();

    const request = supabase
      .from('events' + this.suffix)
      .select(`
        *,
        ethscriptions${this.suffix}(tokenId,slug)
      `)
      .gte('blockNumber', fromBlock)
      .or(`from.eq.${address},to.eq.${address}`)
      .eq('type', 'PhunkBought');

    return from(request).pipe(
      map(res => res.data as any[]),
      map((res: any[]) => res.map((item: any) => {
        const collection = item[`ethscriptions${this.suffix}`];
        delete item[`ethscriptions${this.suffix}`];
        return {
          ...item,
          ...collection,
        };
      })),
    );
  }

  ////////////////////////////////////////////////////////
  // MARKET DATA /////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Fetches market data for a collection
   * @param slug Collection slug
   */
  fetchMarketData(slug: string): Observable<Phunk[]> {
    if (!slug) return of([]);

    // Return cached data if fresh
    const cached = this.marketDataCache.get(slug);
    if (cached && (Date.now() - cached.timestamp) < this.CACHE_TTL) {
      return cached.data;
    }

    const rpcFetch$ = from(
      supabase.rpc(
        'fetch_ethscriptions_with_listings_and_bids' + this.suffix,
        { collection_slug: slug }
      )
    ).pipe(
      map((res: any) => res.data),
      map((res: any[]) => res.map((item: any) => {
        return {
          ...item.ethscription.ethscription,
          listing: item.ethscription.listing ? item.ethscription.listing[0] : null,
          bid: item.ethscription.bid ? item.ethscription.bid[0] : null,
        }
      })),
      switchMap((phunks: Phunk[]) => this.addAttributes(slug, phunks)),
    ) as Observable<any>;

    const result$ = merge(
      rpcFetch$,
      this.watchEthscriptionsBySlug(slug).pipe(
        tap(() => this.marketDataCache.delete(slug)),
        switchMap(() => rpcFetch$)
      ),
      this.watchBidsForSlug(slug).pipe(
        tap(() => this.marketDataCache.delete(slug)),
        switchMap(() => rpcFetch$),
      ),
    ).pipe(shareReplay({ bufferSize: 1, refCount: true }));

    this.marketDataCache.set(slug, { data: result$, timestamp: Date.now() });
    return result$;
  }

  /**
   * Watches the bids table for changes. The bids table isn't keyed by slug,
   * so we watch all inserts/updates and let the per-slug cache invalidation
   * upstream filter to the relevant collection. Bid activity is rare relative
   * to ethscription events so this fan-out is cheap.
   */
  private bidsChannel$: Observable<void> | null = null;
  watchBids(): Observable<void> {
    if (this.bidsChannel$) return this.bidsChannel$;
    this.bidsChannel$ = this.bidChanges().pipe(map(() => undefined), debounceTime(2000), share());
    return this.bidsChannel$;
  }

  /** each bid change as the item's hashId (the bids table is keyed by it, so even a removed bid
   *  carries it), from the one shared channel */
  private bidHashIds$: Observable<string> | null = null;
  bidChanges(): Observable<string> {
    if (this.bidHashIds$) return this.bidHashIds$;
    this.bidHashIds$ = new Observable<string>((subscriber) => {
      let last = '';
      const sub = this.live((next) => supabase
        .channel(`bids_changes${this.suffix}`)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'bids' + this.suffix,
          },
          (payload: any) => { last = String(payload?.new?.hashId || payload?.old?.hashId || '').toLowerCase(); next(); },
        )
        .subscribe()
      // '' = a catch-up after the tab was hidden a while (no particular item): everyone refreshes
      ).subscribe(() => { subscriber.next(last); last = ''; });
      return () => sub.unsubscribe();
    }).pipe(share());
    return this.bidHashIds$;
  }

  /** bid changes on this collection's items only: a bid on another collection no longer reloads
   *  this one. The item's collection is looked up once (tiny read, kept); unknown passes through. */
  watchBidsForSlug(slug: string): Observable<void> {
    return this.bidChanges().pipe(
      mergeMap((hashId) => from(this.slugOfHashId(hashId))),
      filter((s) => s === null || s === slug),
      map(() => undefined),
      debounceTime(2000),
    );
  }

  private slugOfHash = new Map<string, Promise<string | null>>();
  private slugOfHashId(hashId: string): Promise<string | null> {
    if (!hashId) return Promise.resolve(null);
    if (!this.slugOfHash.has(hashId)) {
      this.slugOfHash.set(hashId, (async () => {
        const { data, error } = await supabase.from('ethscriptions' + this.suffix).select('slug').eq('hashId', hashId).maybeSingle();
        if (error) { this.slugOfHash.delete(hashId); return null; }
        return (data?.slug as string) ?? null;
      })());
    }
    return this.slugOfHash.get(hashId)!;
  }

  /**
   * Recover the owner-key a bid is stored under on-chain. V3_4 bids are keyed by
   * (ownerAtBidTime, hashId), so if an item changes hands after a bid is placed
   * the bid becomes "orphaned": it still exists (and is withdrawable) but a lookup
   * by the item's CURRENT owner finds nothing. The indexer records the original
   * key in bids.ownerAddress, so we use it as a fallback to surface the bid.
   * @param hashId The ethscription hashId
   * @returns The ownerAddress the open bid is keyed under, or null if none.
   */
  async getBidOwnerKey(hashId: string): Promise<string | null> {
    const { data } = await supabase
      .from('bids' + this.suffix)
      .select('ownerAddress')
      .eq('hashId', hashId)
      .limit(1)
      .maybeSingle();
    return (data?.['ownerAddress'] as string) ?? null;
  }

  /**
   * Watches for changes to ethscriptions by slug
   * @param slug Collection slug
   */
  /** Public handle on the per-collection realtime channel, for components that
   *  need to refresh when a collection's rows change (e.g. the sales feed). */
  watchCollection(slug: string): Observable<void> {
    return this.watchEthscriptionsBySlug(slug);
  }

  private ethscriptionChannels = new Map<string, Observable<void>>();
  private watchEthscriptionsBySlug(slug: string) {
    if (!this.ethscriptionChannels.has(slug)) {
      const channel$ = new Observable<void>((subscriber) => {
        const sub = this.live((next) => supabase
          .channel(`ethscriptions_changes__${slug}`)
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'ethscriptions' + this.suffix,
              filter: `slug=eq.${slug}`
            },
            next,
          )
          .subscribe()
        ).subscribe(subscriber);

        return () => {
          sub.unsubscribe();
          this.ethscriptionChannels.delete(slug);
        };
      }).pipe(
        debounceTime(3000),
        share()
      );
      this.ethscriptionChannels.set(slug, channel$);
    }
    return this.ethscriptionChannels.get(slug)!;
  }

  ////////////////////////////////////////////////////////
  // EVENTS //////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Fetches events with optional filters
   * @param limit Number of events to fetch
   * @param type Event type filter
   * @param slug Collection slug filter
   */
  private ownedAllCache = new Map<string, Promise<Phunk[]>>();

  /** Drops a wallet's cached holdings; called when one of its transactions completes or an item of it sells. */
  invalidateOwned(address: string | null | undefined) {
    if (address) this.ownedAllCache.delete(address.toLowerCase());
  }

  /**
   * Everything an address holds across every collection, in ONE light query (hashId, tokenId,
   * slug, sha, owner), for the menu's wallet box. Escrowed pieces (held by the market or auction
   * house for this address) count too. Kept for the whole visit (no timer); it is refetched only
   * after invalidateOwned(), i.e. when this wallet's transaction completes or one of its items sells.
   */
  fetchOwnedAllCollections(address: string): Promise<Phunk[]> {
    if (!address) return Promise.resolve([]);
    address = address.toLowerCase();
    const hit = this.ownedAllCache.get(address);
    if (hit) return hit;

    const escrows = [environment.marketAddress, ...((environment as any).oldMarketAddresses || []), (environment as any).auctionAddress]
      .filter(Boolean).map((a: string) => a.toLowerCase());
    const data = (async () => {
      const { data, error } = await supabase
        .from('ethscriptions' + this.suffix)
        .select('hashId,tokenId,slug,sha,owner')
        .or(`owner.eq.${address},and(owner.in.(${escrows.join(',')}),prevOwner.eq.${address})`)
        // the unlaunched Quantum Missing / Quantum Dysto copies are not collections on this site
        .not('slug', 'in', '(quantummissingphunksv67,quantumdystophunkzv67)')
        .order('tokenId')
        .limit(5000);
      if (error) { this.ownedAllCache.delete(address); return []; }
      return (data || []).map((p: any) => ({ ...p, isEscrowed: p.owner !== address } as Phunk));
    })();
    this.ownedAllCache.set(address, data);
    return data;
  }

  /** A transfer into a market's escrow: hidden from activity feeds. */
  private isEscrowDeposit(event: any): boolean {
    if (event?.type !== 'transfer') return false;
    const marketAddrs = [environment.marketAddress, ...((environment as any).oldMarketAddresses || [])];
    return marketAddrs.includes(event.to?.toLowerCase());
  }

  fetchEvents(
    offset: number,
    limit: number,
    type: EventType,
    slug: string,
  ): Observable<Event[]> {
    // Cache key includes all params
    const cacheKey = `${slug}:${type}:${offset}:${limit}`;
    const cached = this.eventsCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < this.CACHE_TTL) {
      return cached.data;
    }

    const isWonFilter = type === 'Won';
    // Bids filter is a composite of marketplace V3_2 BidEntered + auction-house AuctionBid
    const isBidsFilter = (type as string) === 'Bids';
    const singleRead = isWonFilter || isBidsFilter;
    const pLimit = singleRead ? 500 : limit;
    const readRaw = (off: number) => supabase.rpc(
      'fetch_events' + this.suffix,
      {
        p_limit: pLimit,
        p_type: (type && type !== 'All' && !singleRead) ? type : null,
        p_collection_slug: slug,
        p_offset: singleRead ? 0 : off,
      }
    );
    // Escrow deposits are hidden below (the PhunkOffered row says the same thing), so one bulk
    // listing can fill a whole page with rows nobody sees: the strip then shows 2 items, is too
    // short to scroll, and never asks for the next page. Keep reading the following pages until
    // there is half a page to show (at most 10 reads). The result carries nextOffset, where the
    // next page must start reading so pages never overlap.
    let nextOffset = offset + pLimit;
    const query = (async () => {
      const data: any[] = [];
      let off = offset;
      for (let i = 0; i < 10; i++) {
        const res: any = await readRaw(off);
        if (res.error) return i === 0 ? res : { data };
        const raw: any[] = res.data ?? [];
        data.push(...raw);
        off += pLimit;
        nextOffset = off;
        if (singleRead || raw.length < pLimit) break;
        if (data.filter((e: any) => !this.isEscrowDeposit(e)).length >= limit / 2) break;
      }
      return { data };
    })();

    const rpcFetch$ = from(query).pipe(
      map((res: any) => {
        let result = res.data?.map((tx: any) => {
          let type = tx.type;
          if (type === 'transfer') {
            if (tx.to?.toLowerCase() === environment.bridgeAddress) type = 'bridgeOut';
            if (tx.from?.toLowerCase() === environment.bridgeAddress) type = 'bridgeIn';
          }
          return { ...tx, type, } as Event;
        }).filter((event: any) => !this.isEscrowDeposit(event)); // the PhunkOffered event is sufficient
        if (isWonFilter) {
          result = result?.filter((e: any) => e.type === 'PrizeAwarded' || e.type === 'AuctionSettled');
        }
        if (isBidsFilter) {
          result = result?.filter((e: any) =>
            e.type === 'AuctionBid' ||
            e.type === 'BidEntered' ||
            e.type === 'BidAccepted' ||
            e.type === 'BidConfirmed'
          );
        }
        return result;
      }),
      // ERC-721 collections: their auction bids and wins live in the ERC-721 auction house's own
      // tables (auctionBids721, auctions721), not in events, so All / Bids / Auction / Won add them here,
      // and so does AuctionSettled (the sales page asks for it by name), with the wins only.
      switchMap((result: Event[] | undefined) => {
        const isSettledFilter = (type as string) === 'AuctionSettled';
        const withBids = isBidsFilter || type === 'AuctionBid' || !type || type === 'All' || isWonFilter || isSettledFilter;
        if (!withBids || !isErc721c(slug)) return of(result as Event[]);
        return from(this.fetchAuction721Events(slug)).pipe(
          map((extra) => {
            // the win replaces the plain "Transferred to <winner>" row of the same settle transaction
            // (house -> winner, same piece, same block time; fetch_events rows carry no tx hash)
            const winKey = (e: any) => `${e.tokenId}|${String(e.to).toLowerCase()}|${new Date(e.blockTimestamp).getTime()}`;
            const wins = new Set(extra.filter((e: any) => e.type === 'AuctionSettled').map(winKey));
            const rows = (result ?? []).filter((e: any) => !(e.type === 'transfer' && wins.has(winKey(e))));
            const bids = extra.filter((e: any) =>
              (isWonFilter || isSettledFilter) ? e.type === 'AuctionSettled' : (isBidsFilter ? e.type === 'AuctionBid' : true));
            const ts = (e: any) => new Date(e.blockTimestamp).getTime();
            let keep = bids;
            // All is paged by 48: each page takes the bids that fall in its own time span (the
            // first page everything newer, the last page everything older), so none repeat.
            if (!isBidsFilter && type !== 'AuctionBid' && rows.length) {
              const newest = offset === 0 ? Infinity : ts(rows[0]);
              const oldest = rows.length < limit ? -Infinity : ts(rows[rows.length - 1]);
              keep = bids.filter((b) => ts(b) <= newest && ts(b) > oldest);
            }
            return [...rows, ...keep].sort((a: any, b: any) => ts(b) - ts(a));
          }),
        );
      }),
      // where the next page starts reading (see the read loop above); an array property, so
      // callers that only want the rows are unaffected
      map((rows: Event[]) => { if (rows) (rows as any).nextOffset = nextOffset; return rows; }),
    );

    const result$ = merge(
      rpcFetch$,
      this.watchEthscriptionsBySlug(slug).pipe(
        tap(() => this.eventsCache.delete(cacheKey)),
        switchMap(() => rpcFetch$)
      ),
      // Bid lifecycle events (BidEntered/Accepted/Confirmed/Withdrawn/Refunded)
      // land in the events/bids tables, not ethscriptions — so without this the
      // Recent Activity feed wouldn't refresh live when a bid event arrives.
      (slug ? this.watchBidsForSlug(slug) : this.watchBids()).pipe(
        tap(() => this.eventsCache.delete(cacheKey)),
        switchMap(() => rpcFetch$)
      ),
    ).pipe(shareReplay({ bufferSize: 1, refCount: true }));

    this.eventsCache.set(cacheKey, { data: result$, timestamp: Date.now() });
    return result$;
  }

  /** ERC-721 auction bids and wins for one collection, shaped like rows from fetch_events. */
  private async fetchAuction721Events(slug: string): Promise<Event[]> {
    const contract = ERC721C_CONTRACTS[slug]?.toLowerCase();
    if (!contract) return [];
    const [{ data: bidRows, error }, { data: wonRows }] = await Promise.all([
      supabase
        .from('auctionBids721' + this.suffix)
        .select('tokenId,bidder,amount,txHash,logIndex,createdAt')
        .eq('collection', contract)
        .order('createdAt', { ascending: false })
        .limit(500),
      supabase
        .from('auctions721' + this.suffix)
        .select('auctionId,tokenId,winner,amount,settledTx,settledAt')
        .eq('collection', contract)
        .eq('settled', true)
        .eq('outcome', 'sold')
        .order('settledAt', { ascending: false })
        .limit(500),
    ]);
    const bids = error ? [] : (bidRows ?? []);
    const wins = (wonRows ?? []).filter((w: any) => w.winner && w.settledTx);
    if (!bids.length && !wins.length) return [];
    const ids = [...new Set([...bids, ...wins].map((b: any) => Number(b.tokenId)))];
    const { data: items } = await supabase
      .from('ethscriptions' + this.suffix)
      .select('hashId,tokenId,sha')
      .eq('slug', slug)
      .in('tokenId', ids);
    const byId = new Map((items ?? []).map((i: any) => [Number(i.tokenId), i]));
    const house = '0xE3C8d1cf63456535Ad41E47932AF1Fe1708E84C2'.toLowerCase(); // V67AuctionHouse
    const won = wins.map((w: any) => {
      const item = byId.get(Number(w.tokenId));
      return {
        hashId: item?.hashId ?? '',
        sha: item?.sha ?? '',
        slug,
        tokenId: Number(w.tokenId),
        type: 'AuctionSettled',
        from: house,
        to: String(w.winner).toLowerCase(),
        value: BigInt(w.amount ?? 0).toString(),
        txHash: w.settledTx,
        txId: `${w.settledTx}-auction721-won-${w.auctionId}`,
        blockTimestamp: w.settledAt,
      } as unknown as Event;
    });
    return [...won, ...bids.map((b: any) => {
      const item = byId.get(Number(b.tokenId));
      return {
        hashId: item?.hashId ?? '',
        sha: item?.sha ?? '',
        slug,
        tokenId: Number(b.tokenId),
        type: 'AuctionBid',
        from: String(b.bidder).toLowerCase(),
        to: house,
        value: BigInt(b.amount).toString(),
        txHash: b.txHash,
        txId: `${b.txHash}-auction721-bid-${b.logIndex}`,
        blockTimestamp: b.createdAt,
      } as unknown as Event;
    })].filter((e: any) => !!e.hashId);
  }

  /**
   * Fetches events for a single token
   * @param hashId Token hash ID
   */
  fetchSingleTokenEvents(hashId: string): Observable<(Event & { [key: string]: string })[]> {
    const response = supabase
      .from('events' + this.suffix)
      .select(`
        *,
        ethscriptions${this.suffix}(tokenId,slug)
      `)
      .eq('hashId', hashId)
      .order('blockTimestamp', { ascending: false });

    return from(response).pipe(
      switchMap((res: any) => {
        // items we don't index have no history here (and we don't fetch any from outside)
        return of(res.data || []);
      }),
      map((data: any) => {
        return data.map((tx: any) => {
          let type: EventType = tx.type;

          if (tx.type === 'transfer') {
            if (tx.to.toLowerCase() === environment.marketAddress
              || (environment as any).oldMarketAddresses?.includes(tx.to.toLowerCase())) type = 'escrow';
            if (tx.to.toLowerCase() === environment.bridgeAddress) type = 'bridgeOut';
            if (tx.from.toLowerCase() === environment.bridgeAddress) type = 'bridgeIn';
          }

          return {
            ...tx,
            ...tx[`ethscriptions${this.suffix}`],
            type,
          };
        }) as (Event & { [key: string]: string })[];
      }),
    );
  }

  /**
   * Fetches events for a specific user
   * @param address User address
   * @param limit Number of events to fetch
   * @param fromBlock Starting block number
   */
  fetchUserEvents(
    address: string,
    limit: number,
    fromBlock?: number
  ): Observable<any> {

    const query = supabase
    .rpc(
      `fetch_user_events_sepolia`,
      { p_limit: limit, p_address: address.toLowerCase() }
    );

    return from(query).pipe(
      map((res: any) => res.data),
    );
  }

  ////////////////////////////////////////////////////////
  // TOP SALES ///////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Fetches top sales
   * @param limit Number of sales to fetch
   */
  fetchTopSales(limit: number): Observable<any> {
    return of([]);
    // return this.apollo.watchQuery({
    //   query: GET_TOP_SALES,
    //   variables: {
    //     skip: 0,
    //     limit: limit,
    //   },
    //   pollInterval: 5000,
    // }).valueChanges.pipe(
    //   map((result: any) => result.data.events as any[]),
    // );
  }

  ////////////////////////////////////////////////////////
  // PHUNK ///////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Gets hash ID from token ID
   * @param tokenId Token ID
   */
  async getHashIdFromTokenId(slug: string, tokenId: string): Promise<string | null> {
    const query = supabase
      .from('ethscriptions' + this.suffix)
      .select('hashId')
      .eq('slug', slug)
      .eq('tokenId', tokenId);

    const res = await query;
    if (res?.data?.length) return res.data[0]?.hashId;
    return null;
  }

  /**
   * Fetches data for a single Phunk
   * @param hashId Token hash ID
   */
  /**
   * Resolve an ERC-721C item by slug + tokenId (its route key), then hydrate via
   * fetchSinglePhunk. The data model still keys on hashId internally.
   */
  fetchSinglePhunkByTokenId(slug: string, tokenId: string | number): Observable<Phunk> {
    if (!slug || tokenId == null) return of({} as Phunk);
    return from(
      supabase
        .from('ethscriptions' + this.suffix)
        .select('hashId')
        .eq('slug', slug)
        .eq('tokenId', Number(tokenId))
        .limit(1)
    ).pipe(
      switchMap(({ data }: any) => {
        const hashId = data?.[0]?.hashId;
        if (!hashId) return of({ slug, tokenId: Number(tokenId), loading: false } as any as Phunk);
        return this.fetchSinglePhunk(hashId);
      }),
    );
  }

  fetchSinglePhunk(hashId: string): Observable<Phunk> {
    if (!hashId) return of({} as Phunk);

    // Return cached observable if fresh
    const cached = this.phunkCache.get(hashId);
    if (cached && (Date.now() - cached.timestamp) < this.CACHE_TTL) {
      return cached.data;
    }

    function formatPhunkFromResponse(data: any, prefix: string) {
      const collection = data[`collections${prefix}`];
      const collectionName = collection?.name;

      delete data[`collections${prefix}`];

      const newPhunk = { ...data, collection, collectionName } as Phunk;
      newPhunk.isEscrowed = data?.owner === environment.marketAddress
        || (environment as any).oldMarketAddresses?.includes(data?.owner);
      newPhunk.isBridged = data?.owner === environment.bridgeAddress;
      newPhunk.isSupported = !!collection;
      newPhunk.attributes = [];
      return newPhunk;
    }

    let query = supabase
      .from('ethscriptions' + this.suffix)
      .select(`
        *,
        collections${this.suffix}(singleName,slug,name,supply,hasBackgrounds)
      `)
      .eq('hashId', hashId)
      .limit(1);

    const fetch$ = from(query).pipe(
      switchMap(({ data }: any) => {
        const phunk = data[0];
        return of(phunk ? formatPhunkFromResponse(phunk, this.suffix) : null);
      }),
      switchMap((phunk: Phunk | null) => {
        // not one of our collections: show it as unsupported, with no outside lookups
        if (!phunk) return of({ hashId, isSupported: false, consensus: false, loading: false, attributes: [] } as unknown as Phunk);
        const base = {
          ...phunk,
          consensus: true,
          listing: null,
          loading: true,
          attributes: phunk.attributes || [],
        } as Phunk;

        const attributes$ = this.addAttributes(phunk.slug, [phunk]).pipe(
          map(([phunkWithAttrs]) => phunkWithAttrs.attributes || []),
          catchError(() => of([] as any[])),
        );

        const listing$ = from(this.getListingFromHashId(phunk.hashId)).pipe(
          catchError(() => of(null)),
        );

        // Cross-check ownership against the canonical ethscriptions protocol indexer.
        // ERC-721C collections aren't ethscriptions — the protocol indexer has no say over
        // their ownership. Treat as in-consensus so trading (via the QP market) is enabled.
        const consensus$ = isErc721c(phunk.slug)
          ? of(true)
          : this.checkProtocolConsensus(phunk.hashId, phunk.owner);

        // Emit base immediately, then hydrate with attributes + listing + consensus in parallel
        return forkJoin([attributes$, listing$, consensus$]).pipe(
          map(([attributes, listing, consensus]) => ({
            ...phunk,
            consensus,
            attributes,
            listing,
            loading: false,
          } as Phunk)),
          startWith(base),
        );
      }),
      catchError((err) => {
        console.error('fetchSinglePhunk error:', err);
        return of({ hashId, consensus: true, loading: false } as Phunk);
      }),
    );

    // Fetch once + update on real-time DB changes (no polling)
    const result$ = merge(
      fetch$,
      this.watchSinglePhunk(hashId).pipe(
        tap(() => this.phunkCache.delete(hashId)), // Invalidate cache on real-time update
        switchMap(() => fetch$)
      )
    ).pipe(shareReplay({ bufferSize: 1, refCount: true }));

    this.phunkCache.set(hashId, { data: result$, timestamp: Date.now() });
    return result$;
  }

  /**
   * Cross-checks an item's ownership against the canonical ethscriptions protocol
   * indexer (api.ethscriptions.com) — the source of truth that enforces transfer
   * validity. Returns false when our indexed owner disagrees with the protocol's
   * current owner, which (a) shows the "no consensus" notice and (b) gates trading,
   * since the buy/bid/sell actions are wrapped in @if (phunk.consensus).
   *
   * Any API error/timeout resolves to true, so an external outage never falsely
   * blocks trading on otherwise-fine items.
   */
  private checkProtocolConsensus(hashId: string, indexerOwner: string): Observable<boolean> {
    if (!hashId || !indexerOwner) return of(true);
    return this.http.get<any>(`https://api.ethscriptions.com/v2/ethscriptions/${hashId}`).pipe(
      timeout(6000),
      map((res) => {
        const r = res?.result ?? res;
        const protocolOwner = (r?.current_owner || '').toLowerCase();
        if (!protocolOwner) return true; // can't determine → don't block
        return protocolOwner === indexerOwner.toLowerCase();
      }),
      catchError(() => of(true)), // API down/slow → allow, never false-block
    );
  }

  /**
   * Watches for changes to a single Phunk
   * @param hashId Token hash ID
   */
  private watchSinglePhunk(hashId: string) {
    // Both watches ride one channel. They cover the same row on the same page, so
    // opening two cost an extra websocket topic and an extra join/leave against
    // realtime.subscription on every item view, for no added coverage.
    return this.live((next) => supabase
        .channel(`phunk_changes__${hashId}`)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'ethscriptions' + this.suffix,
            filter: `hashId=eq.${hashId}`
          },
          next
        )
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'listings' + this.suffix,
            filter: `hashId=eq.${hashId}`
          },
          next
        )
        .subscribe()
    );
  }

  /**
   * A realtime channel, opened only for real visitors and only while the tab is visible. Crawlers
   * run the page's script too, and every open channel is a realtime connection that makes its page
   * re-read on each change; a background tab has no one to show the change to. Coming back after
   * more than a minute away emits once, so the page catches up on anything it missed.
   */
  private live(open: (next: () => void) => RealtimeChannel): Observable<void> {
    if (IS_BOT || typeof document === 'undefined') return EMPTY;
    return new Observable<void>((subscriber) => {
      let channel: RealtimeChannel | null = null;
      let hiddenAt = document.hidden ? Date.now() : 0;
      const next = () => subscriber.next();
      const sync = () => {
        if (document.hidden) {
          if (channel) { supabase.removeChannel(channel); channel = null; hiddenAt = Date.now(); }
          return;
        }
        if (channel) return;
        channel = open(next);
        if (hiddenAt && Date.now() - hiddenAt > 60_000) next();
        hiddenAt = 0;
      };
      sync();
      document.addEventListener('visibilitychange', sync);
      return () => {
        document.removeEventListener('visibilitychange', sync);
        if (channel) supabase.removeChannel(channel);
      };
    });
  }

  /**
   * Gets listing data for a token from Supabase
   * @param hashId Token hash ID
   */
  async getListingFromHashId(hashId: string | undefined): Promise<Listing | null> {
    if (!hashId) return null;

    try {
      const { data, error } = await supabase
        .from('listings' + this.suffix)
        .select('*')
        .eq('hashId', hashId)
        .limit(1)
        .maybeSingle();

      if (error || !data) return null;
      return data as Listing;
    } catch {
      return null;
    }
  }

  /**
   * Checks consensus status for Phunks
   * @param phunks Array of Phunks to check
   * NOTE: Disabled FlooredApe API calls - just return phunks as-is
   */
  async checkConsensus(phunks: Phunk[]): Promise<Phunk[]> {
    // Disabled consensus checking - FlooredApe API is unreliable
    // Just mark all items as having consensus
    return phunks.map(phunk => ({ ...phunk, consensus: true }));

    // Original implementation (disabled):
    // if (!phunks.length) return [];
    // const prefix = this.suffix.replace('_', '');
    // const hashIds = phunks.map((item: Phunk) => item.hashId);
    // let params: any = new HttpParams().set('consensus', 'true');
    // for (let i = 0; i < hashIds.length; i++) {
    //   params = params.append('transaction_hash[]', hashIds[i]);
    // }
    // const fetchPage = (key?: string): Observable<any> => {
    //   if (key) {
    //     params = params.set('page_key', key);
    //   }
    //   return this.http.get<any>(`https://ethscriptions-api${prefix ? ('-' + prefix) : ''}.flooredape.io/ethscriptions`, { params });
    // };
    // return await firstValueFrom(
    //   fetchPage().pipe(
    //     expand((res: any) => res.pagination.has_more ? fetchPage(res.pagination.page_key) : EMPTY),
    //     reduce((acc: any, res) => res ? [...acc, ...res.result] : acc, []),
    //     map((res: any) => res.map((item: any) => {
    //       const phunk = phunks.find(p => p.hashId === item.transaction_hash);
    //       const consensus = !!phunk && phunk.owner === item.current_owner && (phunk.prevOwner === item.previous_owner || !phunk.prevOwner);
    //       return { ...phunk, consensus };
    //     })),
    //     catchError((err) => {
    //       console.log('checkConsensus', err);
    //       return of(phunks);
    //     })
    //   )
    // );
  }

  ////////////////////////////////////////////////////////
  // CHECKS //////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Checks if addresses are holders
   * @param addresses Array of addresses to check
   */
  addressesAreHolders(addresses: string[]): Observable<any> {
    if (!addresses.length) return of([]);

    const query = supabase
      .rpc('addresses_are_holders_sepolia', { addresses });

    return from(query).pipe(
      map((res: any) => res.data),
    );
  }

  /**
   * Checks if an address is banned
   * @param address Address to check
   */
  async checkIsBanned(address: string): Promise<boolean> {
    if (environment.chainId === 1) return false;
    if (!address) return false;

    const { data, error } = await supabase
      .from('buyBans' + this.suffix)
      .select('*')
      .eq('id', address.toLowerCase());

    if (!data) return false;
    return data?.length > 0;
  }

  ////////////////////////////////////////////////////////
  // COLLECTIONS /////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Fetches collections with preview data
   * @param previewLimit Number of preview items per collection
   */
  fetchCollections(onlyDisabled = false): Observable<Collection[]> {
    // The admin's inactive list stays on the RPC: rare, and it needs every row.
    if (onlyDisabled) return this.fetchCollectionsRpc(true);
    return from(this.fetchCollectionsLight()).pipe(
      catchError(() => of(null)),
      switchMap((light) => light ? of(light) : this.fetchCollectionsRpc(false)),
    );
  }

  private fetchCollectionsRpc(showInactive: boolean): Observable<Collection[]> {
    const params: any = {
      preview_limit: 20,
      show_inactive: showInactive,
    };

    // No realtime channel — collections rarely change, saves DB IO
    return from(
      supabase.rpc(
        'fetch_collections_with_previews' + this.suffix,
        params
      )
    ).pipe(
      map((res: any) => {
        if (!res.data) return [];
        return this.orderCollections(res.data.map((item: any) => ({
          ...item.ethscription,
          previews: item.ethscription?.previews || [],
        })));
      }),
    );
  }

  /**
   * Collections without asking Postgres for anything heavy. A collection's logo and its preview
   * pool only change when it is onboarded, so the build bundles them into data/collections.json
   * (bundle-static-assets.mjs) and a visit reads only the small live columns — active, supply,
   * the mint flags — from the collections table, so admin toggles still apply at once.
   *
   * The RPC this replaces returned ~139 KB on every page load (one logo is a ~100 KB data URI)
   * and sorted every item of every collection by RANDOM() to pick the previews. The random pick
   * now happens here, from the bundled pool.
   *
   * Returns null — and the caller falls back to the RPC — when there is no bundle (dev, sepolia)
   * or a collection went live after this build.
   */
  private async fetchCollectionsLight(): Promise<Collection[] | null> {
    if (this.suffix) return null;
    const res = await fetch(`${environment.staticUrl}/data/collections.json`);
    if (!res.ok) return null;
    const bundled = (await res.json())?.collections;
    if (!bundled) return null;

    const { data, error } = await supabase
      .from('collections')
      .select('id,slug,name,shortName,singleName,description,supply,active,mintEnabled,isMinting,hasBackgrounds')
      .eq('active', true);
    if (error || !data?.length) return null;

    const collections: Collection[] = [];
    for (const row of data as any[]) {
      const b = bundled[row.slug];
      if (!b) return null;
      collections.push({
        ...row,
        image: typeof b.image === 'string' && b.image.startsWith('/') ? environment.staticUrl + b.image : b.image,
        previews: this.pickRandom(b.previews || [], 20),
      });
    }
    return this.orderCollections(collections);
  }

  private orderCollections(collections: Collection[]): Collection[] {
    return collections
      .sort((a, b) => a.id - b.id)
      .filter((item) => !environment.standalone || item.slug === environment.defaultCollection);
  }

  private pickRandom<T>(pool: T[], n: number): T[] {
    const a = pool.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, n);
  }

  /**
   * Prefetch attributes for all collections in background so switching is instant
   */
  private prefetchAttributes(collections: Collection[]): void {
    if (!collections?.length) return;
    for (const c of collections) {
      if (c.slug) this.getAttributes(c.slug).subscribe();
    }
  }

  /**
   * Fetches disabled collections
   */
  fetchDisabledCollections(): Observable<any[]> {
    return this.fetchCollections(true);
  }

  /**
   * Fetches stats for a collection
   * @param slug Collection slug
   * @param days Number of days to fetch stats for
   */
  /**
   * Headline numbers for a collection: floor, listed, sales, volume, supply.
   *
   * Floor/listed deliberately avoid fetch_ethscriptions_with_listings_and_bids —
   * that pulls every item in the collection (8,919 rows for v67) which is far too
   * heavy for something rendered in the header on every page. The listings table
   * holds ~115 rows across ALL collections, so pulling it whole and resolving
   * those hashIds to slugs is two small queries (~300ms) regardless of collection
   * size. Volume and sale count come from the existing get_total_volume RPC.
   */
  private statSummaryCache = new Map<string, { data: Observable<any>; timestamp: number }>();
  fetchCollectionStatSummary(slug: string): Observable<{
    floor: number | null; listed: number; sales: number; volume: number; supply: number;
  }> {
    if (!slug) return of({ floor: null, listed: 0, sales: 0, volume: 0, supply: 0 });

    const cached = this.statSummaryCache.get(slug);
    if (cached && (Date.now() - cached.timestamp) < this.CACHE_TTL) return cached.data;

    // Sales/volume come from get_total_volume, which is now the single definition
    // of a sale across the whole app.
    //
    // This was briefly computed client-side because that RPC double-counted:
    // it matched `PhunkBought OR (transfer AND value != 0)` as separate rows,
    // and one marketplace sale emits BOTH (missing-phunks reported 344 sales
    // at ~2x the real volume). The 2026-09-05 migration dedupes on
    // (txHash, hashId) and adds BidAccepted / AuctionSettled, so the RPC is
    // authoritative again — and unlike the client it can also see OTC sales
    // (a paid transfer with no marketplace event), which needs txHash to
    // identify and fetch_events does not return.
    const endDate = new Date();
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - 100000);

    // ERC-721 auction wins (Phunkmas) are not in events, so get_total_volume misses them: add them.
    const volume$ = from(Promise.all([
      supabase.rpc(`get_total_volume${this.suffix}`, { start_date: startDate, end_date: endDate, slug_filter: slug }),
      this.auction721Totals(slug),
    ])).pipe(
      map(([res, extra]: [any, { sales: number; volume: number }]) => ({
        sales: Number(res?.data?.[0]?.sales ?? 0) + extra.sales,
        volume: Number(res?.data?.[0]?.volume ?? 0) + extra.volume,
      })),
      catchError(() => of({ sales: 0, volume: 0 })),
    );

    // the floor and listed count from the shared floor read (one request, kept a minute, the same
    // one Phleeca Bank uses), and the size from the collections the page already loaded
    const listings$ = from(this.fetchFloorStats()).pipe(
      map((st) => ({ floor: st.floors[slug] ?? null, listed: st.listed[slug] ?? 0 })),
    );

    const collection$ = this.store.select(dataStateSelectors.selectCollections).pipe(
      take(1),
      switchMap((cs: any[]) => {
        const known = cs?.find((c) => c.slug === slug)?.supply;
        if (known) return of(Number(known));
        return from(supabase.from('collections' + this.suffix).select('supply').eq('slug', slug).limit(1))
          .pipe(map((res: any) => Number(res.data?.[0]?.supply ?? 0)));
      }),
    );

    const result$ = forkJoin([volume$, listings$, collection$]).pipe(
      map(([vol, listing, supply]: any) => ({
        floor: listing.floor,
        listed: listing.listed,
        sales: vol.sales,
        volume: vol.volume,
        supply,
      })),
      catchError(() => of({ floor: null, listed: 0, sales: 0, volume: 0, supply: 0 })),
      shareReplay({ bufferSize: 1, refCount: false }),
    );

    this.statSummaryCache.set(slug, { data: result$, timestamp: Date.now() });
    return result$;
  }

  /**
   * Every collection's floor in one go, for the bank's collectibles value: the same two small
   * queries as the stat summary (all live listings, then their slugs), grouped by slug.
   * A collection with nothing listed has no floor and is left out.
   */
  async fetchFloors(): Promise<Record<string, number>> {
    return (await this.fetchFloorStats()).floors;
  }

  /**
   * Every sale the indexer has recorded (marketplace buys, accepted bids, settled auctions; the
   * same three that count as a sale in the stat bar), with its collection, price and date, for the
   * Phederal Reserve's chart. Read once per visit (a few hundred small rows) and kept.
   */
  /**
   * Unique holders per collection, and across all of them ('*'), from the holders_per_collection
   * database function (escrowed/auctioned pieces count for their owner). A few hundred bytes; read
   * once per visit. Hidden collections are left out of every count.
   */
  private holdersOnce: Promise<Record<string, number>> | null = null;
  fetchHolders(exclude: string[] = []): Promise<Record<string, number>> {
    if (!this.holdersOnce) {
      this.holdersOnce = (async () => {
        const { data, error } = await supabase.rpc('holders_per_collection' + this.suffix, { exclude });
        if (error) throw error;
        return Object.fromEntries((data ?? []).map((r: any) => [r.slug, Number(r.holders)]));
      })().catch(e => { this.holdersOnce = null; throw e; });
    }
    return this.holdersOnce;
  }

  /** Each collection's all-time volume in Ξ, from get_total_volume (the app's one definition of a sale):
   *  a few dozen bytes a collection, against the thousands of event rows fetchAllSales reads. */
  private volumesOnce: Promise<Record<string, number>> | null = null;
  fetchVolumes(slugs: string[]): Promise<Record<string, number>> {
    if (!slugs.length) return Promise.reject(new Error('no collections yet'));   // not cached: ask again once they load
    if (!this.volumesOnce) {
      const end = new Date().toISOString();
      this.volumesOnce = Promise.all(slugs.map(async slug => {
        const { data, error } = await supabase.rpc('get_total_volume' + this.suffix,
          { start_date: '1970-01-01T00:00:00Z', end_date: end, slug_filter: slug });
        if (error) throw error;
        // plus the ERC-721 auction wins get_total_volume cannot see (Phunkmas)
        return [slug, Number(data?.[0]?.volume ?? 0) + (await this.auction721Totals(slug)).volume] as const;
      })).then(Object.fromEntries).catch(e => { this.volumesOnce = null; throw e; });
    }
    return this.volumesOnce;
  }

  /** each collection's sales, volume (Ξ) and top sale, already added up in the database
   *  (sales_per_collection, one small call); until that function exists it falls back to reading
   *  every sale and adding them up here */
  private salesStatsOnce: Promise<Record<string, SalesStats>> | null = null;
  fetchSalesStats(): Promise<Record<string, SalesStats>> {
    if (!this.salesStatsOnce) {
      this.salesStatsOnce = this.readSalesStats().catch(e => { this.salesStatsOnce = null; throw e; });
    }
    return this.salesStatsOnce;
  }

  private async readSalesStats(): Promise<Record<string, SalesStats>> {
    const [{ data, error }, auctions] = await Promise.all([
      supabase.rpc('sales_per_collection' + this.suffix),
      this.auction721Sales().catch(() => [] as { slug: string; eth: number }[]),
    ]);
    let out: Record<string, SalesStats>;
    if (!error && data) {
      out = Object.fromEntries((data as any[]).map(r =>
        [r.slug, { n: Number(r.sales), volume: Number(r.volume), top: r.top_sale == null ? null : Number(r.top_sale) }]));
    } else {
      out = {};
      for (const sale of await this.readAllSales()) {
        const st = out[sale.slug] ??= { n: 0, volume: 0, top: null };
        st.n++; st.volume += sale.eth; st.top = Math.max(st.top ?? 0, sale.eth);
      }
    }
    // ERC-721 auction wins (Phunkmas) are not in events, so neither path above counts them
    for (const sale of auctions) {
      const st = out[sale.slug] ??= { n: 0, volume: 0, top: null };
      st.n++; st.volume += sale.eth; st.top = Math.max(st.top ?? 0, sale.eth);
    }
    return out;
  }

  /** a collection's owners and how many items each holds, most first, counted in the database
   *  (owners_per_collection, one small call) and kept for the visit; until that function exists it
   *  falls back to reading every item's owner and counting them here */
  private ownerCountsOnce = new Map<string, { at: number; p: Promise<{ address: string; count: number }[]> }>();
  fetchOwnerCounts(slug: string): Promise<{ address: string; count: number }[]> {
    const hit = this.ownerCountsOnce.get(slug);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.p;
    const p = this.readOwnerCounts(slug).catch(e => { this.ownerCountsOnce.delete(slug); throw e; });
    this.ownerCountsOnce.set(slug, { at: Date.now(), p });
    return p;
  }

  private async readOwnerCounts(slug: string): Promise<{ address: string; count: number }[]> {
    // Supabase hands back at most 1,000 rows per response, so a collection with more owners is
    // read a page at a time (one page for every collection today)
    const owners: { address: string; count: number }[] = [];
    let rpcOk = true;
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.rpc('owners_per_collection' + this.suffix, { p_slug: slug }).range(offset, offset + 999);
      if (error || !data) { rpcOk = false; break; }
      owners.push(...(data as any[]).map(r => ({ address: r.owner, count: Number(r.items) })));
      if (data.length < 1000) break;
    }
    if (rpcOk) return owners;
    const counts: Record<string, number> = {};
    for (let offset = 0; ; offset += 1000) {
      const { data: rows, error: e } = await supabase
        .from('ethscriptions' + this.suffix)
        .select('owner')
        .eq('slug', slug)
        .range(offset, offset + 999);
      if (e) throw e;
      for (const r of rows ?? []) {
        const addr = r.owner?.toLowerCase();
        if (!addr || addr === '0x0000000000000000000000000000000000000000') continue;
        counts[addr] = (counts[addr] || 0) + 1;
      }
      if (!rows || rows.length < 1000) break;
    }
    return Object.entries(counts).map(([address, count]) => ({ address, count })).sort((a, b) => b.count - a.count);
  }

  /** a collection's newest sales (bought, bid accepted, won at auction), newest first, for the sales strip.
   *  The browser keeps the ones it has seen; each read after the first asks only for sales newer than
   *  the newest one it knows (usually none), in one call with each item's picture joined on. */
  async fetchRecentSales(slug: string, limit: number): Promise<Event[]> {
    const key = 'recent-sales:' + slug;
    let known: Event[] = [];
    try { known = JSON.parse(localStorage.getItem(key) || '[]'); } catch { /* storage blocked: read them all */ }
    const newest = known[0]?.blockTimestamp;

    let q = supabase
      .from('events' + this.suffix)
      .select(`hashId,txHash,type,to,value,blockTimestamp,ethscriptions${this.suffix}!inner(slug,sha,tokenId)`)
      .eq(`ethscriptions${this.suffix}.slug`, slug)
      .in('type', ['PhunkBought', 'BidAccepted', 'AuctionSettled'])
      .gt('value', 0)
      .order('blockTimestamp', { ascending: false })
      .limit(limit);
    if (newest) q = q.gt('blockTimestamp', newest);
    const { data, error } = await q;
    if (error) { if (known.length) return known.slice(0, limit); throw error; }

    const fresh = (data ?? []).map((r: any) => {
      const es = r['ethscriptions' + this.suffix];
      return { hashId: r.hashId, txHash: r.txHash, type: r.type, to: r.to, value: r.value,
        blockTimestamp: r.blockTimestamp, sha: es?.sha, slug: es?.slug, tokenId: es?.tokenId } as any as Event;
    });
    // one sale can log more than one event, and an auction that ended with no bidder isn't a sale
    const seen = new Set<string>();
    const sales = [...fresh, ...known].filter(e => {
      if (e.type === 'AuctionSettled' && (!e.to || /^0x0{40}$/i.test(e.to))) return false;
      const k = (e as any).txHash + e.hashId;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, limit);
    try { localStorage.setItem(key, JSON.stringify(sales)); } catch { /* storage full or blocked */ }
    // ERC-721 collections (Phunkmas): their auction wins live in auctions721, not in events. Added
    // after the cache write on purpose: the cache's newest timestamp decides which events to ask
    // for next, so it must only ever hold events.
    if (!isErc721c(slug)) return sales;
    const wins = (await this.fetchAuction721Events(slug).catch(() => [] as Event[]))
      .filter((e: any) => e.type === 'AuctionSettled');
    const ts = (e: any) => Date.parse(e.blockTimestamp) || 0;
    const have = new Set(sales.map((e: any) => (e.txHash || '') + e.hashId));
    return [...sales, ...wins.filter((e: any) => !have.has((e.txHash || '') + e.hashId))]
      .sort((a, b) => ts(b) - ts(a))
      .slice(0, limit);
  }

  /**
   * Every sale won at the ERC-721 auction house, all collections in one read, kept a minute.
   * They live in auctions721 rather than events, so the database's sale totals
   * (sales_per_collection, get_total_volume) do not see them; the totals below add these.
   */
  private auction721SalesOnce: { at: number; p: Promise<{ slug: string; eth: number }[]> } | null = null;
  private auction721Sales(): Promise<{ slug: string; eth: number }[]> {
    if (!this.auction721SalesOnce || Date.now() - this.auction721SalesOnce.at > 60_000) {
      const slugOf = new Map(Object.entries(ERC721C_CONTRACTS).map(([slug, c]) => [c.toLowerCase(), slug]));
      const p = (async () => {
        const { data, error } = await supabase
          .from('auctions721' + this.suffix)
          .select('collection,amount,winner,settledTx')
          .eq('settled', true)
          .eq('outcome', 'sold')
          .limit(5000);
        if (error) throw error;
        return (data ?? [])
          .filter((r: any) => r.winner && r.settledTx && slugOf.has(String(r.collection).toLowerCase()))
          .map((r: any) => ({ slug: slugOf.get(String(r.collection).toLowerCase())!, eth: Number(r.amount ?? 0) / 1e18 }))
          .filter((s) => s.eth > 0);
      })();
      this.auction721SalesOnce = { at: Date.now(), p };
      p.catch(() => { this.auction721SalesOnce = null; });
    }
    return this.auction721SalesOnce.p;
  }

  /** Sales count and volume (Ξ) of one collection's ERC-721 auction wins; zero when it has none. */
  private async auction721Totals(slug: string): Promise<{ sales: number; volume: number; top: number | null }> {
    if (!isErc721c(slug)) return { sales: 0, volume: 0, top: null };
    const mine = (await this.auction721Sales().catch(() => [])).filter((s) => s.slug === slug);
    return {
      sales: mine.length,
      volume: mine.reduce((a, s) => a + s.eth, 0),
      top: mine.length ? Math.max(...mine.map((s) => s.eth)) : null,
    };
  }

  private async readAllSales(): Promise<{ slug: string; eth: number; at: number }[]> {
    const { data: rows, error } = await supabase
      .from('events' + this.suffix)
      .select('hashId,value,blockTimestamp,txHash')
      .in('type', ['PhunkBought', 'BidAccepted', 'AuctionSettled'])
      .gt('value', 0)
      .order('blockTimestamp', { ascending: true })
      .limit(5000);
    if (error) throw error;
    // one sale can log more than one event: count each (tx, item) once
    const seen = new Set<string>();
    const sales = (rows ?? []).filter((r: any) => {
      const k = r.txHash + r.hashId;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // their collections, in batches so the request stays short
    const ids = [...new Set(sales.map((r: any) => r.hashId))];
    const slugOf = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error: e2 } = await supabase
        .from('ethscriptions' + this.suffix).select('hashId,slug').in('hashId', ids.slice(i, i + 100));
      if (e2) throw e2;
      for (const e of data ?? []) slugOf.set((e as any).hashId, (e as any).slug);
    }
    return sales
      .map((r: any) => ({ slug: slugOf.get(r.hashId) || '', eth: Number(r.value) / 1e18, at: Date.parse(r.blockTimestamp) }))
      .filter(s => s.slug && s.eth > 0 && !isNaN(s.at));
  }

  /** Every collection's floor and how many of its pieces are listed, from the same one read. */
  // one floor read shared for a minute (the bank and the owned page's Phleeca banner both ask)
  private floorStatsOnce: { at: number; p: Promise<{ floors: Record<string, number>; listed: Record<string, number>; avgListed: Record<string, number>; avgLow: Record<string, number> }> } | null = null;
  fetchFloorStats(): Promise<{ floors: Record<string, number>; listed: Record<string, number>; avgListed: Record<string, number>; avgLow: Record<string, number> }> {
    if (!this.floorStatsOnce || Date.now() - this.floorStatsOnce.at > 60_000) {
      const p = this.readFloorStats();
      this.floorStatsOnce = { at: Date.now(), p };
      p.catch(() => { this.floorStatsOnce = null; });
    }
    return this.floorStatsOnce.p;
  }

  private async readFloorStats(): Promise<{ floors: Record<string, number>; listed: Record<string, number>; avgListed: Record<string, number>; avgLow: Record<string, number> }> {
    // one request: each listing with its collection joined in (no second lookup by hashId)
    const { data: rows, error } = await supabase
      .from('listings' + this.suffix).select(`hashId,minValue,ethscriptions${this.suffix}(slug)`).eq('listed', true);
    if (error) throw error;
    if (!rows?.length) return { floors: {}, listed: {}, avgListed: {}, avgLow: {} };
    const slugOf = new Map((rows as any[]).map(r => [r.hashId, r[`ethscriptions${this.suffix}`]?.slug]));
    const floors: Record<string, number> = {};
    const listed: Record<string, number> = {};
    const asks: Record<string, number[]> = {};
    for (const r of rows as any[]) {
      const slug = slugOf.get(r.hashId);
      const v = Number(r.minValue) / 1e18;
      if (slug && v > 0) { listed[slug] = (listed[slug] || 0) + 1; (asks[slug] ||= []).push(v); }
      if (slug && v > 0 && !(floors[slug] <= v)) floors[slug] = v;
    }
    // the typical asking price in each collection: the median, so one joke listing (a Ξ8,008,135
    // rock) can't drag it into the millions the way a plain average does
    const median = (xs: number[]) => {
      const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };
    const avgListed = Object.fromEntries(Object.entries(asks).map(([k, xs]) => [k, median(xs)]));
    // the Reserve's other basis: the average of the cheapest 35% of the asks (rounded up, so at
    // least one), so one lowball listing can't drag a collection's value down, and the pricier asks,
    // where the joke ones sit (Ξ80,085, Ξ8,008,135), never push it up
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const avgLow = Object.fromEntries(Object.entries(asks).map(([k, xs]) => [k, mean([...xs].sort((a, b) => a - b).slice(0, Math.ceil(xs.length * 35 / 100)))]));
    return { floors, listed, avgListed, avgLow };
  }

  /**
   * The stat summary, refreshed when the collection's rows change. A sale moves an item's owner,
   * which arrives on the per-collection realtime channel the Recent Activity feed already holds,
   * so this adds no channel and no polling — it just drops the cached summary and re-reads it.
   * (On ERC-721 collections a listing doesn't move the item, so Floor/Listed catch up on the next
   * load or after CACHE_TTL rather than live.)
   */
  watchCollectionStatSummary(slug: string): Observable<{
    floor: number | null; listed: number; sales: number; volume: number; supply: number;
  }> {
    return merge(
      this.fetchCollectionStatSummary(slug),
      this.watchEthscriptionsBySlug(slug).pipe(
        // a change in the collection: drop the shared floor read too, so the re-read is fresh
        tap(() => { this.statSummaryCache.delete(slug); this.floorStatsOnce = null; }),
        switchMap(() => this.fetchCollectionStatSummary(slug)),
      ),
    );
  }

  fetchStats(slug: string, days: number = 1000): Observable<any> {
    const endDate = new Date();
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const query = supabase
      .rpc(
        `get_total_volume${this.suffix}`,
        { start_date: startDate, end_date: endDate, slug_filter: slug }
      );

    const queryTopSales = supabase
      .rpc(
        `fetch_top_sales${this.suffix}`,
        { p_slug: slug, p_limit: 100 }
      );

    return forkJoin([from(query), from(queryTopSales)]).pipe(
      map(([res, topSales]) => ({
        totalVolume: res.data[0],
        topSales: topSales.data,
      })),
      // tap((res) => console.log('fetchStats', res)),
    );
  }

  /**
   * Fetches paginated data with filters
   * @param slug Collection slug
   * @param fromNum Starting number
   * @param toNum Ending number
   * @param filters Optional filters
   */
  fetchAllWithPagination(
    slug: string,
    fromNum: number,
    toNum: number,
    filters?: any,
  ): Observable<MarketState['activeMarketRouteData']> {

    return from(
      supabase.rpc(`fetch_all_with_pagination_new${this.suffix}`, {
        p_slug: slug,
        p_from_num: fromNum,
        p_to_num: toNum,
        p_filters: filters,
      })
    ).pipe(
      switchMap((res: any) => {
        if (res.error) throw res.error;
        const data = res.data;
        const total = data.total_count || data.data?.length || 0;

        return this.getAttributes(slug).pipe(
          map((attributes) => ({
            data: data.data.map((item: Phunk) => ({
              ...item,
              attributes: attributes?.[item.sha] || [],
            } as Phunk)),
            total,
          })),
          catchError(() => of({
            data: data.data.map((item: Phunk) => ({ ...item, attributes: [] } as Phunk)),
            total,
          })),
        )
      }),
      catchError(() => {
        return of({ data: [], total: 0 });
      })
    );
  }

  /**
   * hashIds of a collection's items currently escrowed in the auction-house pool (buyable via
   * per-item buy-now). The /market/all pagination RPC doesn't return `owner`, so the grid can't
   * tell which items are pool items on its own — this fills that gap with one lightweight, indexed
   * read (slug + owner == auctionAddress). Returns an empty set for non-pool collections.
   */
  async fetchPoolHashIds(slug: string): Promise<Set<string>> {
    const auction = ((environment as any).auctionAddress || '').toLowerCase();
    if (!slug || !auction) return new Set<string>();
    // One read per collection per minute, shared by every grid on the page (an item page,
    // its grids and the menu used to each ask again).
    const hit = this.poolHashIdCache.get(slug);
    if (hit && Date.now() - hit.at < 60_000) return hit.ids;
    const ids = (async () => {
      const { data } = await supabase
        .from('ethscriptions' + this.suffix)
        .select('hashId')
        .eq('slug', slug)
        .eq('owner', auction);
      return new Set<string>((data || []).map((r: any) => (r.hashId || '').toLowerCase()));
    })();
    this.poolHashIdCache.set(slug, { at: Date.now(), ids });
    ids.catch(() => this.poolHashIdCache.delete(slug));
    return ids;
  }
  private poolHashIdCache = new Map<string, { at: number; ids: Promise<Set<string>> }>();

  /**
   * Fetches mint progress for a collection
   * @param slug Collection slug
   */
  fetchMintProgress(slug: string): Observable<number> {
    if (!slug) return of(0);

    const query = supabase
      .from('ethscriptions' + this.suffix)
      .select('*', { count: 'exact', head: true })
      .eq('slug', slug);

    const fetch$ = from(query).pipe(
      // tap((res: any) => console.log('fetchMintProgress', res)),
      map((res: any) => res.count || 0),
    );

    return merge(
      fetch$,
      this.watchEthscriptionsBySlug(slug).pipe(
        switchMap(() => fetch$)
      )
    );
  }

  ////////////////////////////////////////////////////////
  // AUCTIONS ////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  // async fetchAuctions(hashId: string): Promise<any> {
  //   let query = supabase
  //     .from('auctions' + this.suffix)
  //     .select('*')
  //     .eq('hashId', hashId)


  //   return from(query).pipe(map((res: any) => {
  //     console.log('fetchSinglePhunk', res);
  //     return res.data[0] || { phunkId };
  //   }));
  // }

  ////////////////////////////////////////////////////////
  // USD /////////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * ETH's current price in the display currencies
   */
  private readonly ethRates = signal<Record<string, number>>({});
  private static readonly FIATS = ['USD', 'MXN', 'JPY', 'CNY', 'IDR'];

  /** 1 ETH in each display currency: Coinbase's exchange rates (one call), else CoinGecko. */
  fetchEthRates(): Observable<Record<string, number>> {
    const pick = (src: Record<string, any>, upper: boolean) => Object.fromEntries(
      DataService.FIATS.map((c) => [c, Number(src?.[upper ? c : c.toLowerCase()]) || 0]).filter(([, v]) => v),
    );
    return this.http.get<any>('https://api.coinbase.com/v2/exchange-rates?currency=ETH').pipe(
      map((res) => pick(res?.data?.rates, true)),
      catchError(() => this.http
        .get<any>(`https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=${DataService.FIATS.join(',').toLowerCase()}`)
        .pipe(map((res) => pick(res?.ethereum, false)), catchError(() => of({})))),
    );
  }

  /**
   * Fetches merkle proofs for a token
   * @param hashId Token hash ID
   */
  fetchProofs(hashId: string): Observable<any> {
    return this.http.get(`http://localhost:3000/merkle-proofs`, {
      params: {
        leaf: hashId
      },
      responseType: 'text'
    });
  }

  /**
   * Fetches leaderboard data
   */
  // the menu asks on every open; the board moves slowly, so one read serves five minutes
  private leaderboardOnce: { at: number; data: any } | null = null;
  fetchLeaderboard(): Observable<any> {
    if (this.leaderboardOnce && Date.now() - this.leaderboardOnce.at < 5 * 60_000) return of(this.leaderboardOnce.data);
    return from(supabase.rpc('fetch_leaderboard' + this.suffix)).pipe(
      map((res: any) => res.data),
      tap((data) => { if (data) this.leaderboardOnce = { at: Date.now(), data }; }),
    );
  }

  /**
   * Fetches a user's points from Supabase
   */
  fetchUserPoints(address: string): Observable<number> {
    return from(
      supabase
        .from('users' + this.suffix)
        .select('points')
        .eq('address', address.toLowerCase())
        .single()
    ).pipe(
      map((res: any) => res.data?.points || 0),
    );
  }

  ////////////////////////////////////////////////////////
  // COMMENTS ////////////////////////////////////////////
  ////////////////////////////////////////////////////////

  /**
   * Fetches comments for a given topic
   * @param rootTopic Topic to fetch comments for
   */
  async fetchComments(rootTopic: string): Promise<CommentWithReplies[]> {
    if (!rootTopic) return [];

    // One read per level of the thread (the topic's comments, then all their replies at once, then
    // the replies to those...), not one read per comment: a reply's topic is its parent's id
    const byTopic = new Map<string, CommentWithReplies[]>();
    let topics = [rootTopic.toLowerCase()];
    for (let depth = 0; topics.length && depth < 20; depth++) {
      const { data, error } = await supabase
        .from('comments' + this.suffix)
        .select('*')
        .in('topic', topics)
        // .eq('deleted', false)
        .order('createdAt', { ascending: false });
      if (error || !data?.length) break;
      for (const c of data) {
        const t = String(c.topic).toLowerCase();
        if (!byTopic.has(t)) byTopic.set(t, []);
        byTopic.get(t)!.push(c);
      }
      topics = data.map((c: any) => String(c.id).toLowerCase());
    }

    const build = (topic: string): CommentWithReplies[] => (byTopic.get(topic) ?? []).map(c => {
      const replies = build(String(c.id).toLowerCase());
      return { ...c, replies: replies.length > 0 ? replies : undefined };
    });
    return build(rootTopic.toLowerCase());
  }

  /**
   * Fetches user avatar for a given address
   * @param address User address
   */
  async getUserAvatar(address: string): Promise<string> {
    const { data, error } = await supabase
      .from('ethscriptions' + this.suffix)
      .select('sha')
      .eq('owner', address.toLowerCase())
      .limit(1);

    if (error) return '';
    return data[0]?.sha || '';
  }
}
