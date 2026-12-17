import { FiatPipe } from '@/pipes/fiat.pipe';
import { Component, ElementRef, ViewChild, inject, ChangeDetectionStrategy } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { FormArray, FormBuilder, FormControl, FormsModule, ReactiveFormsModule } from '@angular/forms';

import { Store } from '@ngrx/store';
import { NgxPaginationModule } from 'ngx-pagination';
import { LazyLoadImageModule } from 'ng-lazyload-image';
import { NgSelectModule } from '@ng-select/ng-select';

import { PhunkGridComponent } from '@/components/phunk-grid/phunk-grid.component';
import { PhunkImageComponent } from '@/components/phunk-image/phunk-image.component';
import { MarketFiltersComponent } from '@/components/market-filters/market-filters.component';
import { PhunkismGalleryComponent, isPhunkismFilter } from '@/components/phunkism-gallery/phunkism-gallery.component';
import { SlideoutComponent } from '@/components/slideout/slideout.component';
import { CommentsComponent } from '@/components/comments/comments.component';
import { PhleecaStripComponent } from '@/components/phleeca-strip/phleeca-strip.component';

import { WalletAddressDirective } from '@/directives/wallet-address.directive';

import { Sorts } from '@/models/pipes';

import { GlobalState, Notification, TraitFilter } from '@/models/global-state';
import { Phunk } from '@/models/db';
import { ERC721C_CONTRACT_SETS, CollectionContracts, isErc721c } from '@/constants/erc721c';

import { DataService } from '@/services/data.service';
import { CartService } from '@/services/cart.service';
import { Web3Service } from '@/services/web3.service';
import { UtilService } from '@/services/util.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';

import { WeiToEthPipe } from '@/pipes/wei-to-eth.pipe';
import { CalcPipe } from '@/pipes/calculate.pipe';
import { FormatCashPipe } from '@/pipes/format-cash.pipe';
import { AttributeFilterPipe } from '@/pipes/attribute-filter';

import { setChat } from '@/state/actions/chat.actions';
import * as appStateSelectors from '@/state/selectors/app-state.selectors';
import * as appStateActions from '@/state/actions/app-state.actions';
import * as dataStateSelectors from '@/state/selectors/data-state.selectors';
import * as marketStateSelectors from '@/state/selectors/market-state.selectors';
import * as marketStateActions from '@/state/actions/market-state.actions';
import { upsertNotification } from '@/state/actions/notification.actions';

import { environment } from 'src/environments/environment';

import { combineLatest, filter, map, tap } from 'rxjs';

const defaultActionState = {
  canList: false,
  canTransfer: false,
  canWithdraw: false,
  canEscrow: false,
};

@Component({
  standalone: true,
  imports: [
    FiatPipe,
    CommonModule,
    RouterModule,
    LazyLoadImageModule,
    NgxPaginationModule,
    NgSelectModule,
    FormsModule,
    ReactiveFormsModule,

    PhunkGridComponent,
    PhunkImageComponent,
    MarketFiltersComponent,
    PhunkismGalleryComponent,
    SlideoutComponent,

    WalletAddressDirective,
    PhleecaStripComponent,
    CommentsComponent,
    WeiToEthPipe,
    CalcPipe,
    FormatCashPipe,
    AttributeFilterPipe,
  ],
  selector: 'app-phunk-grid-view',
  templateUrl: './market.component.html',
  styleUrls: ['./market.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  host: { '[class.owned-bank]': '!!ownedAddress()' },
})

export class MarketComponent {
  readonly cart = inject(CartService);

  @ViewChild('transferAddressInput') transferAddressInput!: ElementRef<HTMLInputElement>;

  env = environment;

  escrowAddress = environment.marketAddress;

  sorts: { label: string, value: Sorts }[] = [
    { label: 'Price Low', value: 'price-low' },
    { label: 'Price High', value: 'price-high' },
    // { label: 'Recent', value: 'recent' },
    { label: 'Token ID', value: 'id' },
    { label: 'Recently Listed', value: 'recently-listed' },
  ];
  activeSortModel: any = this.sorts[0];

  bulkActionsForm = this.fb.group({
    listingPhunks: this.fb.array([]),
    transferPhunks: this.fb.array([]),
    escrowPhunks: this.fb.array([]),
    withdrawPhunks: this.fb.array([]),
    buyPhunks: this.fb.array([]),
  });

  selectedPhunksFormArray: FormArray = this.fb.array([]);
  transferAddress = new FormControl<string | null>('');

  selected: { [string: Phunk['hashId']]: Phunk } = {};
  deselected: Phunk[] = [];
  selectedValue: string = '';

  selectMultipleActive: boolean = false;
  selectAll: boolean = false;

  isListingBulk: boolean = false;
  isTransferingBulk: boolean = false;
  isEscrowingBulk: boolean = false;
  isWithdrawingBulk: boolean = false;
  isBuyingBulk: boolean = false;

  actionsState: {
    canList: boolean,
    canTransfer: boolean,
    canWithdraw: boolean,
    canEscrow: boolean,
  } = defaultActionState;

  activeCollection$ = this.store.select(dataStateSelectors.selectActiveCollection);
  walletAddress$ = this.store.select(appStateSelectors.selectWalletAddress);

  slideoutActive$ = this.store.select(appStateSelectors.selectSlideoutActive).pipe(
    tap((slideoutActive: boolean) => {
      if (!slideoutActive) this.resetState();
    })
  );

  marketType$ = this.store.select(marketStateSelectors.selectMarketType);
  activeMarketRouteData$ = this.store.select(marketStateSelectors.selectActiveMarketRouteData);

  // An owned page wears Phleeca Bank's look from the first frame: it's read straight off the URL
  // (/<slug>/market/owned?address=…), not from the store, so a reload never flashes the plain page
  private routeNow = inject(ActivatedRoute);
  ownedAddress = toSignal(combineLatest([this.routeNow.paramMap, this.routeNow.queryParamMap]).pipe(
    map(([p, q]) => (p.get('marketType') === 'owned' ? q.get('address') : null)),
  ), { initialValue: null });
  ownedSlug = toSignal(this.routeNow.paramMap.pipe(map(p => p.get('slug') || '')), { initialValue: '' });
  /** how many pieces the owned page holds, once its data is in (the banner shows "…" until then) */
  ownedCount = toSignal(this.activeMarketRouteData$.pipe(map((d: any) => d?.data ? d.data.length : null)), { initialValue: null });

  activeTraitFilters$ = this.store.select(marketStateSelectors.selectActiveTraitFilters).pipe(
    map((traitFilters: any) => {
      const traitFiltersCopy = { ...traitFilters };
      delete traitFiltersCopy['address'];
      return traitFiltersCopy as TraitFilter;
    })
  );


  activeSort$ = this.store.select(marketStateSelectors.selectActiveSort).pipe(
    tap((sort: any) => this.activeSortModel = sort)
  );

  blocksBehind$ = this.store.select(appStateSelectors.selectBlocksBehind).pipe(
    map((blocksBehind) => blocksBehind > 50),
  );

  ceil = Math.ceil;
  /** The filter bar's show/hide toggle, on every section and screen size.
   *  Defaults open; the choice is remembered across visits. */
  mobileFiltersOpen = (() => {
    try { return localStorage.getItem('marketFiltersHidden') !== '1'; } catch { return true; }
  })();

  toggleFilters() {
    this.mobileFiltersOpen = !this.mobileFiltersOpen;
    try { localStorage.setItem('marketFiltersHidden', this.mobileFiltersOpen ? '0' : '1'); } catch {}
  }

  objectKeys = Object.keys;
  readonly isPhunkismFilter = isPhunkismFilter;
  readonly isErc721c = isErc721c; // ERC-721C collections (v67) are approval-based — no escrow/withdraw
  objectValues = Object.values;

  usd$ = this.store.select(dataStateSelectors.selectDisplayUsd);
  globalConfig$ = this.store.select(appStateSelectors.selectConfig);

  // Admin preset merged with user's active filters
  effectiveTraitFilters$ = combineLatest([
    this.activeTraitFilters$,
    this.globalConfig$,
    this.activeCollection$,
  ]).pipe(
    map(([userFilters, config, collection]) => {
      const preset = collection?.slug ? (config?.collectionTraitFilters?.[collection.slug] ?? {}) : {};
      if (!Object.keys(preset).length) return userFilters;
      return { ...preset, ...userFilters } as TraitFilter;
    })
  );

  chatActive = false;

  constructor(
    private store: Store<GlobalState>,
    public route: ActivatedRoute,
    public dataSvc: DataService,
    public web3Svc: Web3Service,
    private utilSvc: UtilService,
    private fb: FormBuilder,
    public preferences: PhunkPreferencesService,
  ) {}

  /** The sort options' visible names, in the current language. */
  sortLabel(value: string): string {
    return this.t(({ 'price-low': 'sortPriceLow', 'price-high': 'sortPriceHigh', id: 'sortTokenId', recent: 'sortRecent' } as Record<string, string>)[value] || value);
  }

  t(key: string, params?: Record<string, string | number>): string {
    return this.preferences.t(key, params);
  }

  marketTitle(marketType: string, collectionName: string): string {
    const keyByType: Record<string, string> = {
      all: 'allMarketTitle',
      listings: 'listingsMarketTitle',
      bids: 'bidsMarketTitle',
      owned: 'ownedMarketTitle',
      user: 'userMarketTitle',
      activity: 'activityMarketTitle',
    };
    return this.t(keyByType[marketType] || 'allMarketTitle').replace('%collectionName%', collectionName);
  }

  setSort($event: any): void {
    this.store.dispatch(marketStateActions.setActiveSort({ activeSort: $event }));
  }

  async batchAction(type: 'transfer' | 'escrow' | 'withdraw' | 'list' | 'sweep'): Promise<void> {
    if (!Object.keys(this.selected).length) return;

    if (type === 'sweep') await this.buySelected();
    if (type === 'transfer') await this.transferSelected();
    if (type === 'escrow') await this.escrowSelected();
    if (type === 'list') await this.listSelected();
    if (type === 'withdraw') await this.withdrawSelected();
  }

  // Actions
  async buySelected(): Promise<void> {
    // ERC-721C (QuantumPhunks) collections aren't escrow-based, so the escrow sweep flow below
    // (checkSelected -> form -> submitBatchBuy) finds nothing to buy for them. Route those to the
    // QP market's atomic batch buy instead.
    const selectedPhunks = Object.values(this.selected);
    const set = selectedPhunks[0]?.slug ? ERC721C_CONTRACT_SETS[selectedPhunks[0].slug!] : undefined;
    if (set) {
      await this.sweepErc721c(set, selectedPhunks);
      return;
    }

    this.isBuyingBulk = true;
    this.store.dispatch(appStateActions.setSlideoutActive({ slideoutActive: true }));

    const { inEscrow, notInEscrow, invalid } = await this.checkSelected(true);
    this.deselected = [ ...notInEscrow, ...invalid ];

    const formArray = this.fb.array(inEscrow.map((phunk: Phunk) => this.fb.group({
      phunkId: [phunk.tokenId],
      hashId: [phunk.hashId],
      sha: [phunk.sha],
      listing: {
        minValue: [phunk.listing?.minValue]
      },
    }))) as FormArray;

    this.bulkActionsForm.setControl('buyPhunks', formArray);
    this.selectedPhunksFormArray = this.bulkActionsForm.get('buyPhunks') as FormArray;
  }

  /**
   * Sweep buy for ERC-721C (QuantumPhunks) collections — one atomic `buyPhunkBatch` tx.
   * Reads each selected item's exact on-chain price, keeps only those still for sale, and buys them
   * for the summed value. Gated on `supportsBatchBuy` so it's inert until the market proxy is upgraded.
   */
  private async sweepErc721c(set: CollectionContracts, phunks: Phunk[]): Promise<void> {
    const hashIds = phunks.map((p) => p.hashId).filter(Boolean) as string[];
    let notification: Notification = {
      id: this.utilSvc.createIdFromString('qpSweep' + phunks.map((p) => p.tokenId).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'buyPhunk',
      hashId: hashIds[0],
      hashIds,
      isBatch: true,
    };

    try {
      // buyPhunkBatch only exists on the upgraded impl; until then, don't hand the user a reverting tx.
      if (!(await this.web3Svc.qpSupportsBatchBuy(set.marketplace))) {
        throw new Error(this.t('marketSweepSoon'));
      }

      // Read the live price for each selected item; keep only the ones still listed. The price we
      // read becomes the per-item max we'll pay — the contract skips anything that rose above it (or
      // got sniped/delisted) and refunds the difference, so a mid-sweep purchase can't fail the sweep.
      const collections: string[] = [];
      const tokenIds: number[] = [];
      const maxPrices: string[] = [];
      let total = 0n;
      for (const p of phunks) {
        if (p.tokenId == null) continue;
        const tokenId = Math.abs(p.tokenId);
        const offer = await this.web3Svc.qpGetOffer(set.marketplace, set.nft, tokenId);
        // V4: a listing whose token has moved stays in `offers` but can't be bought; leave it out
        if (offer && offer.isForSale && (await this.web3Svc.qpIsOfferLive(set.marketplace, set.nft, tokenId)) !== false) {
          collections.push(set.nft);
          tokenIds.push(tokenId);
          maxPrices.push(offer.minValue.toString());
          total += offer.minValue;
        }
      }
      if (!tokenIds.length) throw new Error(this.t('marketNoneForSale'));

      this.store.dispatch(upsertNotification({ notification }));

      const hash = await this.web3Svc.qpBatchBuy(set.marketplace, collections, tokenIds, maxPrices, total.toString());
      if (!hash) throw new Error(this.t('txFailed'));

      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));

      const receipt = await this.web3Svc.pollReceipt(hash);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
      this.store.dispatch(upsertNotification({ notification }));
      this.clearSelectedAndClose();
    } catch (err) {
      notification = { ...notification, type: 'error', detail: err };
      this.store.dispatch(upsertNotification({ notification }));
    }
  }

  async transferSelected(): Promise<void> {
    this.isTransferingBulk = true;
    this.store.dispatch(appStateActions.setSlideoutActive({ slideoutActive: true }));

    const { inEscrow, notInEscrow, invalid } = await this.checkSelected();
    this.deselected = [ ...inEscrow, ...invalid ];

    const formArray = this.fb.array(notInEscrow.map((phunk: Phunk) => this.fb.group({
      phunkId: [phunk.tokenId],
      hashId: [phunk.hashId],
      sha: [phunk.sha],
      listPrice: [''],
    }))) as FormArray;

    this.bulkActionsForm.setControl('transferPhunks', formArray);
    this.selectedPhunksFormArray = this.bulkActionsForm.get('transferPhunks') as FormArray;

    setTimeout(() => this.transferAddressInput.nativeElement.focus(), 0);
  }

  async listSelected(): Promise<void> {
    this.isListingBulk = true;
    this.store.dispatch(appStateActions.setSlideoutActive({ slideoutActive: true }));

    // ERC-721 collections: no escrow; the market lists straight from the wallet (approval-based).
    const first = Object.values(this.selected)[0];
    if (first?.slug && ERC721C_CONTRACT_SETS[first.slug]) {
      const mine = Object.values(this.selected).filter((p) => p.tokenId != null);
      this.deselected = [];
      const formArray = this.fb.array(mine.map((phunk: Phunk) => this.fb.group({
        phunkId: [phunk.tokenId],
        hashId: [phunk.hashId],
        sha: [phunk.sha],
        listing: [phunk.listing],
        listPrice: [''],
      }))) as FormArray;
      this.bulkActionsForm.setControl('listingPhunks', formArray);
      this.selectedPhunksFormArray = this.bulkActionsForm.get('listingPhunks') as FormArray;
      return;
    }

    const { inEscrow, notInEscrow } = await this.checkSelected();
    this.deselected = notInEscrow;

    const formArray = this.fb.array(inEscrow.map((phunk: Phunk) => this.fb.group({
      phunkId: [phunk.tokenId],
      hashId: [phunk.hashId],
      sha: [phunk.sha],
      listing: [phunk.listing],
      listPrice: [''],
    }))) as FormArray;

    this.bulkActionsForm.setControl('listingPhunks', formArray);
    this.selectedPhunksFormArray = this.bulkActionsForm.get('listingPhunks') as FormArray;
  }

  async escrowSelected(): Promise<void> {
    this.isEscrowingBulk = true;
    this.store.dispatch(appStateActions.setSlideoutActive({ slideoutActive: true }));

    const { inEscrow, notInEscrow, invalid } = await this.checkSelected();
    this.deselected = [ ...inEscrow, ...invalid ];

    const formArray = this.fb.array(notInEscrow.map((phunk: Phunk) => this.fb.group({
      phunkId: [phunk.tokenId],
      hashId: [phunk.hashId],
      slug: [phunk.slug],
      sha: [phunk.sha],
      listPrice: [''],
    }))) as FormArray;

    this.bulkActionsForm.setControl('escrowPhunks', formArray);
    this.selectedPhunksFormArray = this.bulkActionsForm.get('escrowPhunks') as FormArray;
  }

  async withdrawSelected(): Promise<void> {
    this.isWithdrawingBulk = true;
    this.store.dispatch(appStateActions.setSlideoutActive({ slideoutActive: true }));

    const { inEscrow, notInEscrow } = await this.checkSelected();
    this.deselected = notInEscrow;

    const formArray = this.fb.array(inEscrow.map((phunk: Phunk) => this.fb.group({
      phunkId: [phunk.tokenId],
      hashId: [phunk.hashId],
      sha: [phunk.sha],
      listing: [phunk.listing],
      listPrice: [''],
    }))) as FormArray;

    this.bulkActionsForm.setControl('withdrawPhunks', formArray);
    this.selectedPhunksFormArray = this.bulkActionsForm.get('withdrawPhunks') as FormArray;
  }

  async submitBatchTransfer(): Promise<void> {

    if (!this.bulkActionsForm.value.transferPhunks) return;
    const entries = this.bulkActionsForm.value.transferPhunks as any[];
    const hashIds = entries.map((phunk: any) => phunk.hashId);

    if (!hashIds?.length) return;
    if (!this.transferAddress.value) return;

    // ERC-721C (v67): ERC-721 has no atomic batch transfer, so we send one
    // transferFrom per item sequentially (see transferBatchErc721c).
    const selectedPhunks = Object.values(this.selected);
    const erc721cSet = selectedPhunks[0]?.slug ? ERC721C_CONTRACT_SETS[selectedPhunks[0].slug!] : undefined;
    if (erc721cSet) {
      const to = await this.web3Svc.verifyAddressOrEns(this.transferAddress.value);
      if (!to) return;
      const slug = selectedPhunks[0]?.slug ?? undefined;
      if (this.web3Svc.isAuctionHouse(to)) {
        // A plain transfer to the house strands the pieces; offer the real way in instead.
        const ok = confirm(
          `That address is the Auction House.\n\nA plain transfer would NOT put them up for auction.\n\n` +
          `OK = add these ${entries.length} to the auction (v67 joins the pool, anything else joins the queue in this order)\n` +
          `Cancel = send nothing`
        );
        if (ok) await this.addBatchToAuction(erc721cSet, entries, slug);
        return;
      }
      await this.transferBatchErc721c(erc721cSet, entries, to, slug);
      return;
    }

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('transferPhunk' + hashIds.map((hashId: string) => hashId.substring(2)).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'transferPhunk',
      hashId: hashIds[0],
      hashIds,
      isBatch: true,
    };

    this.store.dispatch(upsertNotification({ notification }));
    this.closeModal();

    try {
      let toAddress: string | null = this.transferAddress.value;
      toAddress = await this.web3Svc.verifyAddressOrEns(toAddress);
      if (!toAddress) throw new Error(this.t('invalidAddress'));

      const hash = await this.web3Svc.batchTransferPhunks(hashIds, toAddress);
      if (!hash) throw new Error(this.t('txFailed'));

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
      this.clearSelectedAndClose();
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

  /**
   * ERC-721C bulk transfer. ERC-721 has no atomic batch transfer, so we send one
   * transferFrom per selected item, in sequence (the wallet prompts for each). The
   * owner is exempt from the collection's operator whitelist, so these go through
   * directly on the NFT contract. Stops the run if the user rejects a prompt.
   */
  private async transferBatchErc721c(
    set: CollectionContracts,
    entries: Array<{ phunkId: number; hashId: string }>,
    toAddress: string,
    slug?: string,
  ): Promise<void> {
    this.closeModal();
    for (const entry of entries) {
      const tokenId = Math.abs(Number(entry.phunkId));
      let notification: Notification = {
        id: this.utilSvc.createIdFromString('transferPhunk' + entry.hashId),
        timestamp: Date.now(),
        slug,
        type: 'wallet',
        function: 'transferPhunk',
        hashId: entry.hashId,
        tokenId,
      };
      this.store.dispatch(upsertNotification({ notification }));

      try {
        const hash = await this.web3Svc.transferNft(set.nft, tokenId, toAddress);
        notification = { ...notification, type: 'pending', hash };
        this.store.dispatch(upsertNotification({ notification }));

        const receipt = await this.web3Svc.pollReceipt(hash!);
        notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
        this.store.dispatch(upsertNotification({ notification }));
      } catch (err) {
        console.log(err);
        notification = { ...notification, type: 'error', detail: err };
        this.store.dispatch(upsertNotification({ notification }));
        break; // user rejected or a tx failed — don't keep firing prompts
      }
    }
    this.clearSelectedAndClose();
  }

  /** "Add to auction": the house pulls the selected pieces in itself (one tx for all), so it auctions them. */
  private async addBatchToAuction(
    set: CollectionContracts,
    entries: Array<{ phunkId: number; hashId: string }>,
    slug?: string,
  ): Promise<void> {
    this.closeModal();
    const hashIds = entries.map(e => e.hashId);
    let notification: Notification = {
      id: this.utilSvc.createIdFromString('auctionAdd' + hashIds.map(h => h.substring(2)).join('')),
      timestamp: Date.now(),
      slug,
      type: 'wallet',
      function: 'auctionAdd',
      hashId: hashIds[0],
      ...(entries.length > 1 ? { hashIds, isBatch: true } : { tokenId: Math.abs(Number(entries[0].phunkId)) }),
    };
    this.store.dispatch(upsertNotification({ notification }));
    try {
      const hash = await this.web3Svc.addToAuctionHouse(set.nft, entries.map(e => Math.abs(Number(e.phunkId))));
      notification = { ...notification, type: 'pending', hash };
      this.store.dispatch(upsertNotification({ notification }));
      const receipt = await this.web3Svc.pollReceipt(hash!);
      notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
    } catch (err) {
      console.log(err);
      notification = { ...notification, type: 'error', detail: err };
    }
    this.store.dispatch(upsertNotification({ notification }));
    this.clearSelectedAndClose();
  }

  async submitBatchListing(): Promise<void> {
    if (!this.bulkActionsForm.value.listingPhunks) return;

    const newListings = this.bulkActionsForm.value.listingPhunks
      .filter((phunk: any) => phunk.listPrice);

    if (!newListings.length) return;

    const listings = newListings.map((phunk: any) => ({ hashId: phunk.hashId, listPrice: phunk.listPrice }))|| [];
    const hashIds = newListings.map((phunk: any) => phunk.hashId) || [];

    if (!hashIds?.length) return;

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('offerPhunkForSale' + hashIds.map((hashId: string) => hashId.substring(2)).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'offerPhunkForSale',
      hashId: hashIds[0],
      hashIds,
      isBatch: true,
    };

    this.store.dispatch(upsertNotification({ notification }));
    this.closeModal();

    try {
      const selectedPhunks = Object.values(this.selected);
      const set = selectedPhunks[0]?.slug ? ERC721C_CONTRACT_SETS[selectedPhunks[0].slug!] : undefined;
      if (set) {
        // ERC-721: one V5 batchOfferPhunkForSale tx (after the one-time collection approval).
        if (!(await this.web3Svc.qpSupportsBatchOffer(set.marketplace))) throw new Error(this.t('txFailed'));
        const items = newListings.filter((p: any) => p.phunkId != null).slice(0, 100);
        await this.web3Svc.qpEnsureApproval(set.nft, set.marketplace);
        const hash = await this.web3Svc.qpBatchOffer(
          set.marketplace,
          items.map(() => set.nft),
          items.map((p: any) => Math.abs(Number(p.phunkId))),
          items.map((p: any) => p.listPrice),
        );
        if (!hash) throw new Error(this.t('txFailed'));
        notification = { ...notification, type: 'pending', hash };
        this.store.dispatch(upsertNotification({ notification }));
        const receipt = await this.web3Svc.pollReceipt(hash);
        notification = { ...notification, type: 'complete', hash: receipt.transactionHash };
        this.store.dispatch(upsertNotification({ notification }));
        this.clearSelectedAndClose();
        return;
      }
      const targetMarket = selectedPhunks.length > 0
        ? this.web3Svc.resolveMarketAddress({ owner: selectedPhunks[0].owner })
        : undefined;
      const hash = await this.web3Svc.batchOfferPhunkForSale(
        listings.map(phunk => phunk.hashId),
        listings.map(phunk => phunk.listPrice),
        targetMarket
      );
      if (!hash) throw new Error(this.t('txFailed'));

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

      this.clearSelectedAndClose();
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

  async submitBatchEscrow(): Promise<void> {
    if (!this.bulkActionsForm.value.escrowPhunks) return;

    const { notInEscrow } = await this.checkSelected();

    const selected: { [string: Phunk['hashId']]: Phunk } = {};
    notInEscrow.forEach((phunk: Phunk) => selected[phunk.hashId] = phunk);
    this.selected = selected;

    const hashIds = Object.values(selected).map((phunk: Phunk) => phunk.hashId);
    const hexString = Object.keys(selected).map(hashId => hashId?.substring(2)).join('');

    const hex = `0x${hexString}`;

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('sendToEscrow' + hashIds.map((hashId: string) => hashId.substring(2)).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'sendToEscrow',
      hashId: hashIds[0],
      hashIds,
      isBatch: true,
    }

    this.store.dispatch(upsertNotification({ notification }));
    this.closeModal();

    try {
      if (!hashIds?.length || hex === '0x') throw new Error(this.t('marketInvalidSelection'));

      const phunks = Object.values(selected);
      const targetMarket = phunks.length > 0
        ? this.web3Svc.resolveMarketAddress({ slug: phunks[0].slug })
        : this.escrowAddress;
      const hash = await this.web3Svc.transferPhunk(hex, targetMarket);
      if (!hash) throw new Error(this.t('txFailed'));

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
      this.clearSelectedAndClose();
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

  async submitBatchWithdraw(): Promise<void> {
    if (!this.bulkActionsForm.value.withdrawPhunks) return;

    const { inEscrow } = await this.checkSelected();

    const selected: { [string: Phunk['hashId']]: Phunk } = {};
    inEscrow.forEach((phunk: Phunk) => selected[phunk.hashId] = phunk);
    this.selected = selected;

    const hashIds = Object.values(selected).map((phunk: Phunk) => phunk.hashId);

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('withdrawPhunk' + hashIds.map((hashId: string) => hashId.substring(2)).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'withdrawPhunk',
      hashId: hashIds[0],
      hashIds,
      isBatch: true,
    };

    this.store.dispatch(upsertNotification({ notification }));
    this.closeModal();

    try {
      if (!hashIds?.length) throw new Error(this.t('marketInvalidSelection'));

      const phunks = Object.values(selected);
      const targetMarket = phunks.length > 0
        ? this.web3Svc.resolveMarketAddress({ owner: phunks[0].owner })
        : undefined;
      const hash = await this.web3Svc.withdrawBatch(Object.keys(selected), targetMarket);
      if (!hash) throw new Error(this.t('txFailed'));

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
      this.clearSelectedAndClose();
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

  async submitBatchBuy(): Promise<void> {
    if (!this.bulkActionsForm.value.buyPhunks) return;

    const { inEscrow } = await this.checkSelected(true);

    const selected: { [string: Phunk['hashId']]: Phunk } = {};
    inEscrow.forEach((phunk: Phunk) => selected[phunk.hashId] = phunk);
    this.selected = selected;

    const hashIds = Object.keys(selected);

    let notification: Notification = {
      id: this.utilSvc.createIdFromString('buyPhunk' + hashIds.map((hashId: string) => hashId.substring(2)).join('')),
      timestamp: Date.now(),
      type: 'wallet',
      function: 'buyPhunk',
      hashId: hashIds[0],
      hashIds,
      isBatch: true,
    };

    this.store.dispatch(upsertNotification({ notification }));
    this.closeModal();

    try {
      if (!hashIds?.length) throw new Error(this.t('marketNoLongerForSale'));

      const phunks = Object.values(selected);
      const targetMarket = phunks.length > 0
        ? this.web3Svc.resolveMarketAddress({ owner: phunks[0].owner })
        : undefined;
      const hash = await this.web3Svc.batchBuyPhunks(phunks, targetMarket);
      if (!hash) throw new Error(this.t('txFailed'));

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
      this.clearSelectedAndClose();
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

  selectedChange($event: any): void {
    this.selectedValue = Object.values(this.selected).reduce(
      (acc: number, phunk: Phunk) => acc += Number(phunk.listing?.minValue || '0'),
    0).toString();

    this.actionsState = {
      canList: false,
      canTransfer: false,
      canWithdraw: false,
      canEscrow: false,
    };

    Object.values(this.selected).forEach((phunk: Phunk) => {
      // console.log({phunk});
      if (phunk.slug && ERC721C_CONTRACT_SETS[phunk.slug]) {
        this.actionsState.canTransfer = true;
        this.actionsState.canList = true;
      } else if (phunk.isEscrowed) {
        this.actionsState.canWithdraw = true;
        this.actionsState.canList = true;
      } else {
        this.actionsState.canTransfer = true;
        this.actionsState.canEscrow = true;
      };
    });
    this.actionsState = { ...this.actionsState };
  }

  setSelectActive() {
    this.selectMultipleActive = !this.selectMultipleActive;
    this.selectAll = false;
    if (!this.selectMultipleActive) {
      this.selected = {};
      this.deselected = [];
    }
  }

  clearSelectedAndClose() {
    this.selectMultipleActive = false;
    this.selectAll = false;
    this.selected = {};
    this.actionsState = defaultActionState;
  }

  closeModal(): void {
    this.store.dispatch(appStateActions.setSlideoutActive({ slideoutActive: false }));
  }

  copyToNext(index: number) {
    this.selectedPhunksFormArray.controls[index + 1].get('listPrice')?.setValue(
      this.selectedPhunksFormArray.controls[index].get('listPrice')?.value
    );
  }

  resetState() {
    this.isListingBulk = false;
    this.isTransferingBulk = false;
    this.isEscrowingBulk = false;
    this.isWithdrawingBulk = false;
    this.isBuyingBulk = false;
    this.selectedPhunksFormArray = this.fb.array([]);
  }

  setChat(toAddress: string) {
    this.store.dispatch(setChat({ active: true, toAddress }));
  }

  // Submissions
  async checkSelected(
    removeOwnedItems = false
  ): Promise<{ notInEscrow: Phunk[], inEscrow: Phunk[], invalid: Phunk[]}> {

    let selected = Object.values(this.selected);
    let invalid: Phunk[] = [];

    if (removeOwnedItems) {
      [ selected, invalid ] = await this.filterOwnedItems(selected);
    }

    [ selected, invalid ] = await this.filterLockedItems(selected);

    selected = await this.dataSvc.checkConsensus(Object.values(selected));

    const consensusInvalid = selected.filter((phunk: Phunk) => phunk.consensus === false);
    invalid = [...invalid, ...consensusInvalid];

    const isMarketAddr = (addr: string) =>
      addr === environment.marketAddress.toLowerCase()
      || (environment as any).oldMarketAddresses?.includes(addr);

    const inEscrow = selected.filter(
      (phunk: Phunk) => isMarketAddr(phunk.owner.toLowerCase())
    );

    const notInEscrow = selected.filter(
      (phunk: Phunk) => !isMarketAddr(phunk.owner.toLowerCase())
    );

    // console.log({ notInEscrow, inEscrow, invalid });
    return { notInEscrow, inEscrow, invalid };
  }

  async filterLockedItems(phunks: Phunk[]): Promise<[Phunk[], Phunk[]]> {
    let validItems: Phunk[] = [];
    let invalidItems: Phunk[] = [];

    validItems = phunks.filter(phunk => !phunk.isBridged);
    invalidItems = phunks.filter(phunk => phunk.isBridged);
    return [validItems, invalidItems];
  }

  async filterOwnedItems(phunks: Phunk[]): Promise<[Phunk[], Phunk[]]> {
    const walletAddress = (await this.web3Svc.getCurrentAddress())?.toLowerCase();
    const marketAddress = environment.marketAddress.toLowerCase();
    const isMarket = (addr: string) =>
      addr === marketAddress || (environment as any).oldMarketAddresses?.includes(addr);
    let validItems: Phunk[] = [];
    let invalidItems: Phunk[] = [];

    phunks.forEach(phunk => {
      const owner = phunk.owner.toLowerCase();
      if (
        (isMarket(owner) && phunk.prevOwner === walletAddress) ||
        owner === walletAddress
      ) {
        invalidItems.push(phunk);
      } else {
        validItems.push(phunk);
      }
    });

    return [validItems, invalidItems];
  }

}
