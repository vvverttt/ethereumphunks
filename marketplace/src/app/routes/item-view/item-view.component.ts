import { FiatPipe } from '@/pipes/fiat.pipe';
import { CommonModule, TitleCasePipe } from '@angular/common';
import { Router, ActivatedRoute, RouterModule } from '@angular/router';
import { FormControl, FormsModule, ReactiveFormsModule } from '@angular/forms';
import { ViewChild, ViewChildren, ElementRef, QueryList, Component, signal, inject, ChangeDetectionStrategy } from '@angular/core';

import { formatEther } from 'viem';
import { HttpClient } from '@angular/common/http';

import { Store } from '@ngrx/store';
import { LazyLoadImageModule } from 'ng-lazyload-image';
import { combineLatest, debounceTime, distinctUntilChanged, filter, firstValueFrom, fromEvent, map, shareReplay, switchMap, take, tap } from 'rxjs';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';

import { PhunkBillboardComponent } from '@/components/phunk-billboard/phunk-billboard.component';
import { TxHistoryComponent } from '@/components/tx-history/tx-history.component';
import { BreadcrumbsComponent } from '@/components/breadcrumbs/breadcrumbs.component';
import { CommentsComponent } from '@/components/comments/comments.component';

import { WalletAddressDirective } from '@/directives/wallet-address.directive';

import { TraitCountPipe } from '@/pipes/trait-count.pipe';
import { RarityTierPipe } from '@/pipes/rarity-tier.pipe';
import { WeiToEthPipe } from '@/pipes/wei-to-eth.pipe';
import { FormatCashPipe } from '@/pipes/format-cash.pipe';
import { QueryParamsPipe } from '@/pipes/query-params.pipe';
import { tokenNumber } from '@/pipes/token-number.pipe';
import { IsNumberPipe } from '@/pipes/is-number';

import { DataService } from '@/services/data.service';
import { Web3Service } from '@/services/web3.service';
import { ThemeService } from '@/services/theme.service';
import { UtilService } from '@/services/util.service';
import { EthsRocksService } from '@/services/ethsrocks.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { PoolBuyNowService, BuyItemTier } from '@/services/pool-buy-now.service';
import { StaleDepositService } from '@/services/stale-deposit.service';
import { OwnerActionsService } from '@/services/owner-actions.service';

import { Phunk } from '@/models/db';
import { GlobalState, Notification } from '@/models/global-state';

import * as appStateActions from '@/state/actions/app-state.actions';
import * as appStateSelectors from '@/state/selectors/app-state.selectors';

import * as dataStateSelectors from '@/state/selectors/data-state.selectors';

import * as marketStateActions from '@/state/actions/market-state.actions';

import { selectNotifications } from '@/state/selectors/notification.selectors';
import { upsertNotification } from '@/state/actions/notification.actions';

import { setChat } from '@/state/actions/chat.actions';

import { environment } from 'src/environments/environment';

import { ERC721C_CONTRACTS, ERC721C_CONTRACT_SETS, isErc721c, slugFromContract } from '@/constants/erc721c';
import { CartService } from '@/services/cart.service';

interface ActionsState {
  sell: boolean;
  withdraw: boolean;
  transfer: boolean;
  escrow: boolean;
  privateSale: boolean;
  evolve: boolean;
  devolve: boolean;
  bid: boolean;
};

@Component({
  standalone: true,
  imports: [
    FiatPipe,
    CommonModule,
    FormsModule,
    ReactiveFormsModule,
    RouterModule,

    LazyLoadImageModule,

    PhunkBillboardComponent,
    TxHistoryComponent,
    WalletAddressDirective,
    BreadcrumbsComponent,
    CommentsComponent,

    TraitCountPipe,
    RarityTierPipe,
    TitleCasePipe,
    WeiToEthPipe,
    FormatCashPipe,
    QueryParamsPipe,
    IsNumberPipe,
  ],
  selector: 'app-phunk-item-view',
  templateUrl: './item-view.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./item-view.component.scss']
})
export class ItemViewComponent {

  /**
   * The heading for an item: its real name where the collection gives one
   * (Phikings 10370 is "Gisli"), otherwise "<singleName> <tokenId>".
   *
   * `name` comes from the ethscriptions row itself, so it is present on the
   * very first paint. An earlier version fetched a names JSON over HTTP, which
   * made the numbered fallback render first and visibly swap a moment later —
   * storing it on the row removes that entirely. NULL for every collection that
   * numbers its items, which falls through to the numbered form.
   */
  displayName(phunk: any): string {
    if (phunk?.name) return phunk.name;

    const single = phunk?.collection?.singleName ?? '';
    return `${single} ${tokenNumber(phunk?.tokenId, phunk?.slug)}`;
  }


  objectValues = Object.values;

  @ViewChild('sellPriceInput') sellPriceInput!: ElementRef<HTMLInputElement>;
  // @ViewChild('revShareInput') revShareInput!: ElementRef<HTMLInputElement>;
  @ViewChild('transferAddressInput') transferAddressInput!: ElementRef<HTMLInputElement>;

  @ViewChildren('collapsable') collapsable!: QueryList<ElementRef<HTMLDivElement>>;

  explorerUrl = environment.explorerUrl;
  externalMarketUrl = environment.externalMarketUrl;
  escrowAddress = environment.marketAddress;

  // ERC-721C collections (slug -> NFT contract). Shared with routing + the item-link pipe.
  readonly erc721cContracts = ERC721C_CONTRACTS;
  readonly cart = inject(CartService);

  // Temporary: only quantumphunks.eth may place bids on ERC-721C collections for now.
  readonly qpBidderAllowed = '0x19d57a31b982d3d75c16358795a4d19c803e4a72';
  oldMarketAddresses: string[] = (((environment as any).oldMarketAddresses) || []).map((a: string) => a.toLowerCase());

  // Placing bids is enabled in the UI ONLY for these collections. Every other
  // collection hides the Place Bid button (e.g. the viewing-only V67 collections,
  // Phikings, etc.). NOTE: withdrawing/confirming an EXISTING bid is never gated,
  // so anyone with an open bid can always pull it back, on any collection.
  private readonly bidsEnabledSlugs = new Set([
    'missing-phunks', 'dysto-phunks', 'ethsrocks',
  ]);

  bidsEnabled(phunk: Phunk | null | undefined): boolean {
    return (!!phunk?.slug && this.bidsEnabledSlugs.has(phunk.slug)) || isErc721c(phunk?.slug);
  }

  // ── ERC-721C (QuantumPhunks market) helpers ──────────────────────────────────
  /** Contract set for an ERC-721C collection (undefined for ethscription collections). */
  private qpSet(phunk: Phunk | null | undefined) {
    return phunk?.slug ? ERC721C_CONTRACT_SETS[phunk.slug] : undefined;
  }
  /** Positive tokenId for on-chain calls. */
  private posTokenId(phunk: Phunk): number {
    const t = phunk.tokenId ?? 0;
    return t < 0 ? -t : t;
  }

  actionsState = signal<ActionsState>({
    sell: false,
    withdraw: false,
    transfer: false,
    escrow: false,
    privateSale: false,
    evolve: false,
    devolve: false,
    bid: false,
  });

  transferAddress = new FormControl<string | null>('');
  listPrice = new FormControl<number | undefined>(undefined);
  // revShare = new FormControl<number | undefined>(undefined);
  listToAddress = new FormControl<string | null>('');
  bidPrice = new FormControl<number | undefined>(undefined);

  currentBid = signal<{ bidder: string; value: string; valueWei: bigint; acceptedBlock: number; accepted: boolean } | null>(null);

  // The owner-key the loaded currentBid is actually stored under on-chain. Usually
  // this equals bidOwner(phunk), but for an "orphaned" bid (item changed hands after
  // the bid was placed) it's the previous owner recovered from the indexer. Withdraw/
  // confirm must use THIS key, not the current owner, or the tx reverts ("No bid").
  private bidKeyOwner: string | null = null;
  /** the item and owner the per-item contract reads were last made for */
  private lastReadKey = '';

  singlePhunk$ = this.route.params.pipe(
    filter((params: any) => !!params.hashId || (!!params.contract && !!params.tokenId)),
    distinctUntilChanged((prev, curr) =>
      prev.hashId === curr.hashId && prev.contract === curr.contract && prev.tokenId === curr.tokenId),
    switchMap((params: any) => params.hashId
      ? this.dataSvc.fetchSinglePhunk(params.hashId)
      : this.dataSvc.fetchSinglePhunkByTokenId(slugFromContract(params.contract) || '', params.tokenId)),
    tap((phunk: any) => {
      if (phunk?.slug) {
        this.store.dispatch(marketStateActions.setMarketSlug({ marketSlug: phunk.slug }));
      }
      // the item arrives twice (a quick copy, then the full one) and again on every live update;
      // its contract reads only need redoing when the item or its owner changes
      const readKey = `${phunk?.hashId}|${phunk?.owner}|${phunk?.prevOwner}|${phunk?.slug}`;
      if (readKey === this.lastReadKey) return;
      this.lastReadKey = readKey;
      this.isRegisteredPair.set(false);
      this.evolveCost.set(null);
      if (phunk?.hashId && this.web3Svc.isEvolveSlug(phunk.slug)) {
        this.web3Svc.readEvolveContract('registered', [phunk.hashId])
          .then((result: boolean) => {
            this.isRegisteredPair.set(result);
            if (result && this.web3Svc.isOgEvolveSlug(phunk.slug)) {
              this.loadEvolveCost(phunk.hashId);
            }
          })
          .catch(() => this.isRegisteredPair.set(false));
      }
      // no free claims are being given out, so they aren't read (loadFreeClaims is kept for when they are)
      this.freeClaims.set(0);
      this.currentBid.set(null);
      if (phunk?.hashId && phunk?.owner) {
        this.loadCurrentBid(phunk);
      }
      // Auction-house pool item? Resolve the fixed-price buy-now tier for the connected wallet.
      this.refreshPoolBuyNow(phunk);
    }),
    shareReplay(1),
  );

  pendingTx$ = this.store.select(selectNotifications).pipe(
    filter((transactions) => !!transactions),
    switchMap((transactions) => this.singlePhunk$.pipe(
      filter((phunk) => !!phunk),
      map((phunk) => transactions.filter((tx) => tx?.hashId === phunk?.hashId && (tx.type === 'pending' || tx.type === 'wallet'))[0]),
    )),
  );

  isCooling$ = combineLatest([
    this.store.select(appStateSelectors.selectCooldowns),
    this.store.select(appStateSelectors.selectCurrentBlock),
  ]).pipe(
    switchMap(([cooldowns, currentBlock]) => this.singlePhunk$.pipe(
      filter((phunk) => !!phunk),
      map((phunk) => {
        const cooldownBlock = cooldowns?.[phunk?.hashId || ''];
        if (!cooldownBlock || cooldownBlock <= 0) return false;
        if (currentBlock > 0 && currentBlock >= cooldownBlock + this.web3Svc.maxCooldown) return false;
        return true;
      }),
    )),
  );

  blocksBehind$ = this.store.select(appStateSelectors.selectBlocksBehind).pipe(
    map((blocksBehind) => blocksBehind > 50),
  );

  globalConfig$ = this.store.select(appStateSelectors.selectConfig);
  walletAddress$ = this.store.select(appStateSelectors.selectWalletAddress);
  connected$ = this.store.select(appStateSelectors.selectConnected);
  theme$ = this.store.select(appStateSelectors.selectTheme);
  usd$ = this.store.select(dataStateSelectors.selectDisplayUsd);
  currentBlock$ = this.store.select(appStateSelectors.selectCurrentBlock);

  /** Contract's confirmBid cooldown (ETHSCRIPTION_TRANSFER_COOLDOWN_BLOCKS). */
  readonly BID_CONFIRM_COOLDOWN = 5;

  scrollY$ = fromEvent(document, 'scroll').pipe(
    map(() => (window.scrollY / 2) * -1),
  );

  isMobile$ = this.store.select(appStateSelectors.selectIsMobile);

  isRegisteredPair = signal<boolean>(false);
  evolveCost = signal<string | null>(null);
  freeClaims = signal<number>(0);

  expanded = false;

  /** a market deposit that never counted, for the piece the connected wallet holds (see StaleDepositService) */
  staleSvc = inject(StaleDepositService);
  private ownerActions = inject(OwnerActionsService);
  clearingStale = signal(false);

  async clearStale(phunk: Phunk): Promise<void> {
    this.clearingStale.set(true);
    try { await this.ownerActions.clearStaleDeposit(phunk); } catch { /* the notification shows the error */ }
    this.clearingStale.set(false);
  }

  constructor(
    private store: Store<GlobalState>,
    private http: HttpClient,
    public route: ActivatedRoute,
    public router: Router,
    public dataSvc: DataService,
    public web3Svc: Web3Service,
    public themeSvc: ThemeService,
    private utilSvc: UtilService,
    private ethsrocksSvc: EthsRocksService,
    public preferences: PhunkPreferencesService,
    private poolBuySvc: PoolBuyNowService,
  ) {
    // Live-refresh the current bid status (Accepted → Confirm, withdrawn, etc.)
    // when the bids table changes — so a bidder watching the item page sees the
    // owner's accept land without a manual reload.
    // Only a change to THIS item's bid re-reads it (a bid elsewhere used to re-read it on-chain too).
    this.dataSvc.bidChanges().pipe(
      switchMap((hashId) => this.singlePhunk$.pipe(take(1), filter((phunk) => !hashId || phunk?.hashId?.toLowerCase() === hashId))),
      debounceTime(2000),
      takeUntilDestroyed(),
    ).subscribe((phunk) => {
      if (phunk?.hashId && phunk?.owner) this.loadCurrentBid(phunk);
    });

    // Buy-now eligibility (which tier / price) is per-wallet, so re-resolve whenever the connected
    // account changes for the item currently on screen.
    this.walletAddress$.pipe(
      switchMap(() => this.singlePhunk$.pipe(take(1))),
      takeUntilDestroyed(),
    ).subscribe((phunk) => this.refreshPoolBuyNow(phunk));

    // the connected wallet's own piece: does the market hold a deposit for it that never counted?
    // the current block is read only while this item needs it: a withdraw cooldown on it, or the
    // visitor's own accepted bid waiting out its confirm blocks
    let releaseBlocks: (() => void) | null = null;
    combineLatest([this.store.select(appStateSelectors.selectCooldowns), this.singlePhunk$, this.walletAddress$, toObservable(this.currentBid)]).pipe(
      map(([cooldowns, phunk, address, bid]) =>
        !!(phunk && cooldowns?.[phunk.hashId] > 0) || !!(bid?.accepted && address && bid.bidder?.toLowerCase() === address.toLowerCase())),
      distinctUntilChanged(),
      takeUntilDestroyed(),
    ).subscribe({
      next: (need) => {
        if (need && !releaseBlocks) releaseBlocks = this.web3Svc.wantBlocks();
        if (!need && releaseBlocks) { releaseBlocks(); releaseBlocks = null; }
      },
      complete: () => { releaseBlocks?.(); releaseBlocks = null; },
    });

    combineLatest([this.walletAddress$, this.singlePhunk$]).pipe(takeUntilDestroyed())
      .subscribe(([address, phunk]) => { if (phunk) this.staleSvc.check(address, [phunk as any]); });

    // Arriving from the Account Details terminal with ?action=: once the piece is on screen,
    // open that action's form (never sends anything by itself) and bring the actions into view.
    combineLatest([this.route.queryParamMap, this.singlePhunk$]).pipe(
      filter(([q, phunk]) => !!q.get('action') && !!phunk?.hashId),
      take(1),
      takeUntilDestroyed(),
    ).subscribe(([q]) => setTimeout(() => this.openAction(q.get('action') || ''), 600));
  }

  /** Open one action's form from a deep link; delist / withdraw / bids just show their buttons. */
  private openAction(action: string): void {
    if (action === 'sell') this.sellPhunk();
    else if (action === 'escrow') this.escrowPhunk();
    else if (action === 'transfer') this.transferPhunkAction();
    document.querySelector('.actions-wrapper')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // ─── Auction-house per-item buy-now (pool items) ─────────────────────────────
  // A "pool item" is one currently held by the auction house (owner == auction address). It has no
  // normal listing; the ONLY way to buy it is buyItem() at a fixed tier price (0.167 EthsRocks /
  // 0.267 Missing-Dysto / 0.367 public — lowest eligible wins). Auctions are disabled.
  readonly auctionAddress = (((environment as any).auctionAddress as string) || '').toLowerCase();

  poolBuy = signal<{ tier: BuyItemTier; priceEth: string; priceWei: bigint; proof: string[] } | null>(null);
  poolBuyLoading = signal<boolean>(false);
  private poolBuyHashId: string | null = null;

  isPoolItem(phunk: Phunk | null | undefined): boolean {
    return !!phunk?.owner && phunk.owner.toLowerCase() === this.auctionAddress && !!this.auctionAddress;
  }

  /** Resolve whether the on-screen item is a buyable pool item and, if so, the wallet's best tier. */
  async refreshPoolBuyNow(phunk: Phunk | null | undefined): Promise<void> {
    this.poolBuy.set(null);
    if (!phunk?.hashId || !this.isPoolItem(phunk)) { this.poolBuyHashId = null; return; }
    this.poolBuyHashId = phunk.hashId;
    this.poolBuyLoading.set(true);
    try {
      const [inPool, config] = await Promise.all([
        this.poolBuySvc.isInPool(phunk.hashId),
        this.poolBuySvc.getConfig(),
      ]);
      if (!inPool || !config.itemEnabled) return;
      const address = await firstValueFrom(this.walletAddress$);
      const resolved = await this.poolBuySvc.resolveTier(address, config);
      if (!resolved) return;
      // Guard against a stale async resolve for an item the user has since navigated away from.
      if (this.poolBuyHashId !== phunk.hashId) return;
      this.poolBuy.set({
        tier: resolved.tier,
        priceWei: resolved.priceWei,
        priceEth: formatEther(resolved.priceWei),
        proof: resolved.proof,
      });
    } catch {
      this.poolBuy.set(null);
    } finally {
      this.poolBuyLoading.set(false);
    }
  }

  async submitPoolBuy(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId || !this.isPoolItem(phunk)) return;

    const connected = await firstValueFrom(this.connected$);
    if (!connected) { this.web3Svc.connect(); return; }

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('buyItem' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'buyPhunk',
      hashId,
      tokenId: phunk.tokenId,
    };
    this.store.dispatch(upsertNotification({ notification }));

    try {
      // Re-read live config immediately before sending: the owner can change a tier price/switch at
      // any time, and eligibility is per-wallet. This guarantees the exact on-chain value + a fresh
      // proof, so the tx can't revert on a stale snapshot.
      const config = await this.poolBuySvc.getConfig();
      const address = await firstValueFrom(this.walletAddress$);
      const resolved = await this.poolBuySvc.resolveTier(address, config);
      if (!resolved) throw new Error(this.t('auctionBuyNowUnavailable'));

      notification = { ...notification, value: Number(formatEther(resolved.priceWei)) };
      this.store.dispatch(upsertNotification({ notification }));

      const hash = await this.poolBuySvc.buyItem(hashId, resolved.tier, resolved.proof, resolved.priceWei);
      if (!hash) throw new Error(this.t('couldNotProcessTx'));

      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) } }));
      await this.refreshPoolBuyNow(phunk);
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  t(key: string, params?: Record<string, string | number>): string {
    return this.preferences.t(key, params);
  }

  private weiToEthPipe = new WeiToEthPipe();

  /** Translated "Accepting escrows your X and accepts the ΞY bid…" hint (interpolated). */
  bidEscrowHintText(phunk: Phunk): string {
    const name = phunk.collection?.singleName || 'item';
    const value = this.weiToEthPipe.transform(this.currentBid()?.value ?? null);
    return this.t('bidEscrowHint').replace('%name%', name).replace('%value%', String(value));
  }

  /** Translated placeholder for the bid input ("Must exceed Y ETH" / "Bid amount in ETH"). */
  bidAmountPlaceholderText(): string {
    const bid = this.currentBid();
    if (!bid) return this.t('bidAmountPlaceholder');
    return this.t('mustExceedEth').replace('%v%', String(this.weiToEthPipe.transform(bid.value)));
  }

  sellPhunk(): void {
    this.closeAll();
    this.actionsState.update((state) => ({ ...state, sell: true }));
    setTimeout(() => this.sellPriceInput?.nativeElement.focus(), 0);
  }

  bidPhunk(): void {
    this.closeAll();
    this.actionsState.update((state) => ({ ...state, bid: true }));
  }

  closeBid(): void {
    this.actionsState.update((state) => ({ ...state, bid: false }));
    this.bidPrice.setValue(undefined);
  }

  escrowPhunk(): void {
    this.closeAll();
    this.actionsState.update((state) => ({ ...state, escrow: true }));
  }

  transferPhunkAction(): void {
    this.closeAll();
    this.actionsState.update((state) => ({ ...state, transfer: true }));
    setTimeout(() => this.transferAddressInput?.nativeElement.focus(), 0);
  }

  privateSalePhunkAction(): void {
    this.actionsState.update((state) => ({ ...state, privateSale: true }));
  }

  closeListing(): void {
    this.actionsState.update((state) => ({ ...state, sell: false }));
    this.closePrivateSale();
    this.clearAll();
  }

  closeEscrow(): void {
    this.actionsState.update((state) => ({ ...state, escrow: false }));
  }

  closeTransfer(): void {
    this.actionsState.update((state) => ({ ...state, transfer: false }));
    this.clearAll();
  }

  closePrivateSale(): void {
    this.actionsState.update((state) => ({ ...state, privateSale: false }));
  }

  clearAll(): void {
    this.listPrice.setValue(undefined);
    this.listToAddress.setValue('');
    this.transferAddress.setValue('');
    this.bidPrice.setValue(undefined);
  }

  closeAll(): void {
    this.closeListing();
    this.closeTransfer();
    this.closeEscrow();
    this.closeBid();
  }

  async submitListing(phunk: Phunk): Promise<void> {

    const hashId = phunk.hashId;

    if (!hashId) throw new Error('Invalid hashId');
    if (!this.listPrice.value) return;

    const value = this.listPrice.value;
    // const revShare = (this.revShare.value || 0) * 1000;
    let address = this.listToAddress.value || undefined;

    // console.log({hashId, value, address});

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('offerPhunkForSale' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'offerPhunkForSale',
      hashId,
      tokenId: phunk.tokenId,
      value,
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      await this.checkConsenus(phunk);

      if (address) {
        if (address?.endsWith('.eth')) {
          const ensOwner = await this.web3Svc.getEnsOwner(address);
          if (!ensOwner) throw new Error('ENS name not registered');
          address = ensOwner;
        }
        const validAddress = this.web3Svc.verifyAddress(address);
        if (!validAddress) throw new Error(this.t('invalidAddress'));
      }

      const targetMarket = this.web3Svc.resolveMarketAddress({ owner: phunk.owner, slug: phunk.slug });

      let hash;
      const set = this.qpSet(phunk);
      if (set) {
        // ERC-721C: approval-based listing on the QP market (no escrow).
        await this.web3Svc.qpEnsureApproval(set.nft, set.marketplace);
        hash = await this.web3Svc.qpOfferForSale(set.marketplace, set.nft, this.posTokenId(phunk), value);
      } else if (phunk.isEscrowed) {
        // Escrowed path: direct listing first.
        try {
          hash = await this.web3Svc.offerPhunkForSale(hashId, value, address, targetMarket);
        } catch (err: any) {
          const msg = `${err?.shortMessage || ''} ${err?.message || ''}`.toLowerCase();
          if (msg.includes('not in escrow') || msg.includes('escrow')) {
            // Indexed state can lag; recover by doing escrow+list.
            hash = await this.web3Svc.escrowAndOfferPhunkForSale(hashId, value, address, targetMarket);
          } else {
            throw err;
          }
        }
      } else {
        // UI shows not-escrowed, but check on-chain — indexed state can lag.
        const actuallyEscrowed = await this.web3Svc.isInEscrow(hashId, targetMarket);
        if (actuallyEscrowed) {
          hash = await this.web3Svc.offerPhunkForSale(hashId, value, address, targetMarket);
        } else {
          hash = await this.web3Svc.escrowAndOfferPhunkForSale(hashId, value, address, targetMarket);
        }
      }

      // this.initNotificationMessage();
      this.store.dispatch(upsertNotification({ notification }));

      notification = {
        ...notification,
        type: 'pending',
        hash,
      };

      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);

      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };
      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);

      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
      this.clearAll();
    }
  }

  async submitBid(phunk: Phunk): Promise<void> {
    if (!this.bidsEnabled(phunk)) return; // bids only enabled on allowlisted collections
    // Temporary gate: only quantumphunks.eth may bid on ERC-721C collections right now.
    if (isErc721c(phunk.slug)) {
      const addr = (await firstValueFrom(this.walletAddress$))?.toLowerCase();
      if (addr !== this.qpBidderAllowed) throw new Error(this.t('itemBiddingRestricted'));
    }
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');
    if (!this.bidPrice.value || this.bidPrice.value <= 0) return;
    if (!phunk.owner) throw new Error('Phunk has no owner');

    const value = this.bidPrice.value;

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('enterBid' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'enterBid',
      hashId,
      tokenId: phunk.tokenId,
      value,
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      const set = this.qpSet(phunk);
      const hash = set
        ? await this.web3Svc.qpEnterBid(set.marketplace, set.nft, this.posTokenId(phunk), value)
        : await this.web3Svc.enterBid(hashId, this.bidOwner(phunk), value);

      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);

      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      await this.loadCurrentBid(phunk);
      this.store.dispatch(appStateActions.checkHasWithdrawal());
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
      this.closeBid();
    }
  }

  async withdrawBidAction(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId || !phunk.owner) throw new Error('Invalid bid context');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('withdrawBid' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'withdrawBid',
      hashId,
      tokenId: phunk.tokenId,
    };
    this.store.dispatch(upsertNotification({ notification }));

    try {
      const set = this.qpSet(phunk);
      const hash = set
        ? await this.web3Svc.qpWithdrawBid(set.marketplace, set.nft, this.posTokenId(phunk))
        : await this.web3Svc.withdrawBid(hashId, this.bidKeyOwner ?? this.bidOwner(phunk));
      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      await this.loadCurrentBid(phunk);
      this.store.dispatch(appStateActions.checkHasWithdrawal());
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async acceptBidAction(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    const bid = this.currentBid();
    if (!hashId || !bid) throw new Error('No bid to accept');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('acceptBid' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'acceptBid',
      hashId,
      tokenId: phunk.tokenId,
    };
    this.store.dispatch(upsertNotification({ notification }));

    try {
      const set = this.qpSet(phunk);
      let hash;
      if (set) {
        // ERC-721C: approval-based, single tx (no escrow).
        await this.web3Svc.qpEnsureApproval(set.nft, set.marketplace);
        hash = await this.web3Svc.qpAcceptBid(set.marketplace, set.nft, this.posTokenId(phunk), bid.value);
      } else {
        // If the phunk isn't escrowed yet, escrow + accept in ONE tx (V3_3 combined path).
        // If it's already escrowed, the plain acceptBid suffices.
        let actuallyEscrowed = phunk.isEscrowed;
        if (!actuallyEscrowed) {
          // Indexed state can lag — confirm on-chain before deciding the path.
          actuallyEscrowed = await this.web3Svc.isInEscrow(hashId);
        }
        hash = actuallyEscrowed
          ? await this.web3Svc.acceptBid(hashId, bid.bidder, bid.value)
          : await this.web3Svc.escrowAndAcceptBid(hashId, bid.bidder, bid.value);
      }

      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      await this.loadCurrentBid(phunk);
      this.store.dispatch(appStateActions.checkHasWithdrawal());
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async confirmBidAction(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId || !phunk.owner) throw new Error('Invalid bid context');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('confirmBid' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'confirmBid',
      hashId,
      tokenId: phunk.tokenId,
    };
    this.store.dispatch(upsertNotification({ notification }));

    try {
      const hash = await this.web3Svc.confirmBid(hashId, this.bidKeyOwner ?? this.bidOwner(phunk));
      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      await this.loadCurrentBid(phunk);
      this.store.dispatch(appStateActions.checkHasWithdrawal());
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  /** The address a bid is keyed against. When a phunk is escrowed, the market
   *  contract is `owner` and the real owner is `prevOwner` — bids must be keyed
   *  to the real owner (the escrow depositor), since only they can acceptBid
   *  and confirmBid transfers from them. When not escrowed, it's the owner. */
  bidOwner(phunk: Phunk): string {
    if (phunk.isEscrowed && phunk.prevOwner) return phunk.prevOwner;
    if (phunk.nft?.owner) return phunk.nft.owner;
    return phunk.owner!;
  }

  /** True if the item is currently held by the old EtherPhunks market (listed there) —
   *  the owner must withdraw it from there before they can accept a bid on this market. */
  isOnOldMarket(phunk: Phunk): boolean {
    return this.oldMarketAddresses.includes((phunk?.owner || '').toLowerCase());
  }

  /** A bid is "orphaned" when the item changed hands after the bid was placed:
   *  it's keyed on-chain to a previous owner (bidKeyOwner) that is no longer the
   *  current owner, so the current owner CANNOT accept it (only the bidder can
   *  withdraw). Detected by bidKeyOwner != the current bid owner. */
  isOrphanedBid(phunk: Phunk): boolean {
    if (!this.currentBid() || !this.bidKeyOwner) return false;
    return this.bidKeyOwner.toLowerCase() !== this.bidOwner(phunk).toLowerCase();
  }

  /** True only if the connected wallet is the address the bid is actually keyed to
   *  on-chain (bidKeyOwner) and the bid is still open — i.e. it can really be accepted. */
  canAcceptBid(address: string | null | undefined): boolean {
    const bid = this.currentBid();
    if (!bid || bid.accepted || !address || !this.bidKeyOwner) return false;
    return this.bidKeyOwner.toLowerCase() === address.toLowerCase();
  }

  /** Role-aware "what happens next" guidance for the current bid, shown on the
   *  item page so both the owner and the bidder always know the next step. */
  bidNextStep(phunk: Phunk, address: string | null | undefined): string | null {
    const bid = this.currentBid();
    if (!bid || !address) return null;
    const a = address.toLowerCase();
    const isBidder = bid.bidder.toLowerCase() === a;
    const isOwner = this.bidOwner(phunk).toLowerCase() === a;

    if (!bid.accepted) {
      // Orphaned/dead bid — keyed to a past owner; not acceptable from here.
      if (this.isOrphanedBid(phunk)) {
        if (isBidder) return this.t('bidOrphanedBidder');
        if (isOwner) return this.t('bidOrphanedOwner');
        return null;
      }
      if (isOwner) {
        return this.isOnOldMarket(phunk)
          ? this.t('bidStep2WithdrawFirst')
          : this.t('bidStep2Accept');
      }
      if (isBidder) {
        return this.isOnOldMarket(phunk)
          ? this.t('bidStep1OnOldMarket')
          : this.t('bidStep1Waiting');
      }
      return null; // other viewers: the bid line + Place Bid (to outbid) is enough
    }
    // accepted — cooldown / confirm phase
    if (isBidder) return this.t('bidStep3Confirm');
    if (isOwner) return this.t('bidAcceptedOwnerWaiting');
    return this.t('bidAcceptedAwaitingConfirm');
  }

  /** Blocks the bidder still has to wait before confirmBid will succeed.
   *  Returns 0 when the bid is confirmable now (or no accepted bid). */
  confirmBlocksRemaining(currentBlock: number): number {
    const bid = this.currentBid();
    if (!bid || !bid.accepted || !bid.acceptedBlock) return 0;
    const ready = bid.acceptedBlock + this.BID_CONFIRM_COOLDOWN;
    return currentBlock > 0 && currentBlock < ready ? ready - currentBlock : 0;
  }

  /**
   * QP market V4: the item's listing still sits in our data, but its token moved after it was
   * listed (or the seller cancelled all), so the contract will never sell it. Read on-chain.
   */
  listingDead = signal(false);
  private listingDeadFor = '';

  /** The listing to act on: null when it is dead on-chain (shown as not for sale). */
  liveListing(phunk: Phunk) {
    return this.listingDead() && this.listingDeadFor === phunk?.hashId ? null : phunk?.listing;
  }

  private async checkListingLive(phunk: Phunk, set: { marketplace: string; nft: string }): Promise<void> {
    if (!phunk.listing?.listed) { this.listingDead.set(false); return; }
    const live = await this.web3Svc.qpIsOfferLive(set.marketplace, set.nft, this.posTokenId(phunk));
    this.listingDeadFor = phunk.hashId;
    this.listingDead.set(live === false);   // unreadable = trust the listing; the buy re-checks
  }

  async loadCurrentBid(phunk: Phunk): Promise<void> {
    this.bidKeyOwner = null;
    if (!phunk?.hashId || !phunk?.owner) {
      this.currentBid.set(null);
      return;
    }
    const set = this.qpSet(phunk);
    if (set) {
      void this.checkListingLive(phunk, set);
      // ERC-721C: bids live on the QP market, keyed by (collection, tokenId) — no orphan logic.
      const b = await this.web3Svc.qpGetBid(set.marketplace, set.nft, this.posTokenId(phunk));
      this.currentBid.set(b && b.hasBid
        ? { bidder: b.bidder, value: b.value.toString(), valueWei: b.value, acceptedBlock: 0, accepted: false }
        : null);
      return;
    }

    let keyOwner = this.bidOwner(phunk);
    let bid = await this.web3Svc.getBid(keyOwner, phunk.hashId);

    // Fallback for "orphaned" bids: if the item changed hands after the bid was
    // placed, the bid is keyed to a previous owner and a lookup by the current
    // owner finds nothing. Recover the original key from the indexer so the bidder
    // can still see — and withdraw — their locked ETH.
    if (!(bid && bid.hasBid)) {
      const storedKey = await this.dataSvc.getBidOwnerKey(phunk.hashId);
      if (storedKey && storedKey.toLowerCase() !== keyOwner.toLowerCase()) {
        const recovered = await this.web3Svc.getBid(storedKey, phunk.hashId);
        if (recovered && recovered.hasBid) {
          bid = recovered;
          keyOwner = storedKey;
        }
      }
    }

    if (bid && bid.hasBid) {
      this.bidKeyOwner = keyOwner;
      const acceptedBlock = Number(bid.acceptedBlock);
      this.currentBid.set({
        bidder: bid.bidder,
        value: bid.value.toString(),
        valueWei: bid.value,
        acceptedBlock,
        accepted: acceptedBlock > 0,
      });
    } else {
      this.currentBid.set(null);
    }
  }

  async sendToEscrow(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;

    if (!hashId) throw new Error('Invalid hashId');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('sendToEscrow' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'sendToEscrow',
      hashId,
      tokenId: phunk.tokenId,
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      await this.checkConsenus(phunk);

      const targetMarket = this.web3Svc.resolveMarketAddress({ slug: phunk.slug });
      const tokenId = phunk.hashId;
      const hash = await this.web3Svc.sendEthscriptionToContract(tokenId, targetMarket);

      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      // this.setNotificationCompleteMessage(receipt);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);

      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async phunkNoLongerForSale(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('phunkNoLongerForSale' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'phunkNoLongerForSale',
      hashId,
      tokenId: phunk.tokenId,
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      const set = this.qpSet(phunk);
      const hash = set
        ? await this.web3Svc.qpNoLongerForSale(set.marketplace, set.nft, this.posTokenId(phunk))
        : await this.web3Svc.phunkNoLongerForSale(hashId, this.web3Svc.resolveMarketAddress({ owner: phunk.owner }));
      if (!hash) throw new Error(this.t('couldNotProcessTx'));

      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);

      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);

      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  /** Locks the buy button from click until the tx is mined or fails (no double submit). */
  buyPending = signal(false);

  async buyPhunk(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');
    if (this.buyPending()) return;
    this.buyPending.set(true);

    const value = phunk.listing?.minValue;

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('buyPhunk' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'buyPhunk',
      hashId,
      tokenId: phunk.tokenId,
      value: Number(this.web3Svc.weiToEth(value)),
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      await this.checkConsenus(phunk);
      if (!phunk.prevOwner) throw new Error('Invalid prevOwner');

      const set = this.qpSet(phunk);
      let hash;
      if (set) {
        // ERC-721C: read the exact on-chain price (avoid JS number precision loss) and buy on the QP market.
        const offer = await this.web3Svc.qpGetOffer(set.marketplace, set.nft, this.posTokenId(phunk));
        if (!offer || !offer.isForSale) throw new Error(this.t('itemNotForSale'));
        if ((await this.web3Svc.qpIsOfferLive(set.marketplace, set.nft, this.posTokenId(phunk))) === false) {
          this.listingDeadFor = phunk.hashId;
          this.listingDead.set(true);
          throw new Error(this.t('listingDeadNote'));
        }
        hash = await this.web3Svc.qpBuy(set.marketplace, set.nft, this.posTokenId(phunk), offer.minValue.toString());
      } else {
        const targetMarket = this.web3Svc.resolveMarketAddress({ owner: phunk.owner });
        hash = await this.web3Svc.batchBuyPhunks([phunk], targetMarket);
      }

      if (!hash) throw new Error(this.t('couldNotProcessTx'));

      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);

      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      this.buyPending.set(false);
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async transferPhunk(phunk: Phunk, address?: string): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('transferPhunk' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'transferPhunk',
      hashId,
      tokenId: phunk.tokenId,
    };
    let cancelled = false;

    try {
      let toAddress: string | null = address || this.transferAddress.value;
      toAddress = await this.web3Svc.verifyAddressOrEns(toAddress);
      if (!toAddress) throw new Error(this.t('invalidAddress'));

      const set = this.qpSet(phunk);
      // A plain transfer to the auction house strands the piece; offer the real way in instead.
      const toHouse = !!set && this.web3Svc.isAuctionHouse(toAddress);
      if (toHouse && !confirm(
        `That address is the Auction House.\n\nA plain transfer would NOT put it up for auction.\n\n` +
        `OK = add it to the auction (v67 joins the pool, anything else joins the back of the queue)\n` +
        `Cancel = send nothing`
      )) {
        cancelled = true;
        this.closeTransfer();
        return;
      }
      if (toHouse) {
        notification = { ...notification, id: this.utilSvc.createIdFromString('auctionAdd' + hashId), function: 'auctionAdd' };
      }

      this.closeTransfer();
      this.store.dispatch(upsertNotification({ notification }));

      let hash: string | undefined;
      if (toHouse) {
        hash = await this.web3Svc.addToAuctionHouse(set!.nft, [this.posTokenId(phunk)]);
      } else if (set) {
        // ERC-721C (e.g. cryptophunksv67): move via transferFrom on the NFT contract.
        // The owner is exempt from the operator whitelist, so a direct transfer works
        // even though third-party marketplace approvals stay blocked.
        hash = await this.web3Svc.transferNft(set.nft, this.posTokenId(phunk), toAddress);
      } else {
        await this.checkConsenus(phunk);
        hash = await this.web3Svc.transferPhunk(hashId, toAddress);
      }
      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);
      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      if (!cancelled) this.store.dispatch(upsertNotification({ notification }));
      this.clearAll();
    }
  }

  async withdrawPhunk(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('withdrawPhunk' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'withdrawPhunk',
      hashId,
      tokenId: phunk.tokenId,
    };

    try {
      this.store.dispatch(upsertNotification({ notification }));

      const targetMarket = this.web3Svc.resolveMarketAddress({ owner: phunk.owner });
      const hash = await this.web3Svc.withdrawPhunk(hashId, targetMarket);
      if (!hash) throw new Error(this.t('couldNotProcessTx'));
      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);
      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async loadEvolveCost(hashId: string): Promise<void> {
    try {
      const pairId = await this.web3Svc.readEvolveContract('pairIdOf', [hashId]);
      const paid = await this.web3Svc.readEvolveContract('feePaid', [pairId]);
      if (paid) {
        this.evolveCost.set('0');
      } else {
        const fee = await this.web3Svc.readEvolveContract('evolveFee') as bigint;
        this.evolveCost.set(formatEther(fee));
      }
    } catch {
      this.evolveCost.set(null);
    }
  }

  async submitEvolve(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('evolvePhunk' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'evolvePhunk',
      hashId,
      tokenId: phunk.tokenId,
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      await this.checkConsenus(phunk);

      const hash = await this.web3Svc.evolvePhunk(hashId);
      if (!hash) throw new Error(this.t('couldNotProcessTx'));

      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);
      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async submitDevolve(phunk: Phunk): Promise<void> {
    const hashId = phunk.hashId;
    if (!hashId) throw new Error('Invalid hashId');

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('devolvePhunk' + hashId),
      timestamp: Date.now(),
      slug: phunk.slug,
      type: 'wallet',
      function: 'devolvePhunk',
      hashId,
      tokenId: phunk.tokenId,
    };

    this.store.dispatch(upsertNotification({ notification }));

    try {
      await this.checkConsenus(phunk);

      const hash = await this.web3Svc.devolvePhunk(hashId);
      if (!hash) throw new Error(this.t('couldNotProcessTx'));

      notification = {
        ...notification,
        type: 'pending',
        hash,
      };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };

      this.store.dispatch(appStateActions.addCooldown({ cooldown: { [hashId]: Number(receipt.blockNumber) }}));
    } catch (err) {
      console.log(err);
      notification = {
        ...notification,
        type: 'error',
        detail: err,
      };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async checkConsenus(phunk: Phunk): Promise<void> {
    const res = await this.dataSvc.checkConsensus([phunk]);
    if (!res[0]?.consensus) throw new Error(this.t('itemNoConsensus'));
  }

  expand(): void {
    this.expanded = !this.expanded;
  }

  async loadFreeClaims(): Promise<void> {
    const address = this.web3Svc.getCurrentAddress();
    if (!address) return;
    try {
      const claims = await this.ethsrocksSvc.getFreeClaims(address);
      this.freeClaims.set(Number(claims));
    } catch {}
  }

  async submitFreeClaim(): Promise<void> {
    let notification: Notification = {
      id: 'freeClaim-' + Date.now(),
      timestamp: Date.now(),
      type: 'pending',
      function: 'freeClaim',
      hashId: '',
    };

    try {
      this.store.dispatch(upsertNotification({ notification }));
      const hash = await this.ethsrocksSvc.freeClaim();
      notification = { ...notification, hash: hash || '' };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = {
        ...notification,
        type: 'complete',
        hash: receipt.transactionHash,
      };
      this.freeClaims.update(v => Math.max(0, v - 1));
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    } finally {
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async setChat() {
    this.store.dispatch(setChat({
      active: true,
      toAddress: '0xf1Aa941d56041d47a9a18e99609A047707Fe96c7'
    }));
  }

  private readonly ATTR_COUNT_EXCLUDE = ['type', 'phunk type', 'punk type', 'skin type', 'gender', 'animal', 'species', 'special'];

  getPhunkAttrCount(attributes: any[]): number {
    return attributes.filter((a, i) => i > 0 && !this.ATTR_COUNT_EXCLUDE.includes((a.k || '').toLowerCase())).length;
  }

  getAttrCountRarity(slug: string, attrCount: number): { rarityClass: string; rarityLabel: string; pct: string; count: number } {
    try {
      const raw = localStorage.getItem(`${slug}__attr_page`);
      if (raw) {
        const cached = JSON.parse(raw);
        const row = cached.countRows?.find((r: any) => r.numTraits === attrCount);
        if (row) return {
          rarityClass: row.rarity.toLowerCase().replace(/ /g, '-'),
          rarityLabel: row.rarity,
          pct: row.pct,
          count: row.count,
        };
      }
    } catch {}
    return { rarityClass: 'common', rarityLabel: 'Common', pct: '', count: 0 };
  }
}
