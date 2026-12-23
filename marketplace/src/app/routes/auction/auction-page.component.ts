import { Component, OnDestroy, OnInit, computed, inject, signal, effect, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { Store } from '@ngrx/store';
import { combineLatest, distinctUntilChanged, firstValueFrom } from 'rxjs';
import { toObservable } from '@angular/core/rxjs-interop';
import { formatEther, encodePacked, keccak256 } from 'viem';
import { supabase } from '@/services/supabase';
const suffix = environment.chainId === 1 ? '' : '_sepolia';
import { getWalletClient, getChainId, reconnect } from '@wagmi/core';

import { environment } from 'src/environments/environment';
import { GlobalState } from '@/models/global-state';
import { Web3Service } from '@/services/web3.service';
import { SpriteService } from '@/services/sprite.service';
import { PhunkImageComponent } from '@/components/phunk-image/phunk-image.component';
import { AUCTIONS_LIVE, AuctionService, AuctionData, AuctionBidEvent, SettledAuction } from '@/services/auction.service';
import { BuyNowWhitelistService } from '@/services/buy-now-whitelist.service';
import { ThemeService } from '@/services/theme.service';

const AUCTION_SWAP_ABI = [
  { inputs: [{ name: 'sendHashId', type: 'bytes32' }, { name: 'receiveHashId', type: 'bytes32' }, { name: 'proof', type: 'bytes32[]' }], name: 'swap', outputs: [], stateMutability: 'payable', type: 'function' },
  { inputs: [{ name: 'hashId', type: 'bytes32' }], name: 'cancelSwapDeposit', outputs: [], stateMutability: 'nonpayable', type: 'function' },
  { inputs: [{ name: '', type: 'address' }, { name: '', type: 'bytes32' }], name: 'userEthscriptionPossiblyStored', outputs: [{ type: 'bool' }], stateMutability: 'view', type: 'function' },
  { inputs: [{ name: '', type: 'address' }, { name: '', type: 'bytes32' }], name: 'blocksRemainingUntilValidTransfer', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
  { inputs: [], name: 'swapFee', outputs: [{ type: 'uint256' }], stateMutability: 'view', type: 'function' },
] as const;
import { PhunkInfoComponent } from '@/components/auction/phunk-info/phunk-info.component';
import { BidPanelComponent } from '@/components/auction/bid-panel/bid-panel.component';
import { BidEasterEggComponent } from '@/components/auction/bid-easter-egg/bid-easter-egg.component';
import { AuctionSliderComponent } from '@/components/auction/auction-slider/auction-slider.component';
import { AuctionSwitchComponent } from '@/components/auction/auction-switch/auction-switch.component';
import { AuctionAboutComponent } from '@/components/auction/auction-about/auction-about.component';

import * as appStateSelectors from '@/state/selectors/app-state.selectors';
import * as dataStateSelectors from '@/state/selectors/data-state.selectors';
import * as dataStateActions from '@/state/actions/data-state.actions';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { IS_BOT } from '@/utils/is-bot';

const AUCTION_SLUG_KEY = 'EtherPhunks_auction_collection';

function readAuctionSlug(): string {
  try { return localStorage.getItem(AUCTION_SLUG_KEY) || ''; } catch { return ''; }
}

// Buy-now tier prices are fixed, so we display them from constants instead of reading them on-chain
// on every refresh (saves RPC). Only an actual purchase reads the live price (doBuyNow), so the tx
// value always matches the contract even if the owner is mid-changing it. Tier 1 = Missing/Dysto,
// Tier 2 = EthsRocks.
const BUYNOW_TIER1_ETH = '0.267';
const BUYNOW_TIER2_ETH = '0.167';

@Component({
  selector: 'app-auction-page',
  standalone: true,
  imports: [
    CommonModule,
    PhunkInfoComponent,
    BidPanelComponent,
    BidEasterEggComponent,
    AuctionSliderComponent,
    PhunkImageComponent,
    AuctionSwitchComponent,
    AuctionAboutComponent,
  ],
  providers: [AuctionService],
  templateUrl: './auction-page.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./auction-page.component.scss'],
})
export class AuctionPageComponent implements OnInit, OnDestroy {
  private readonly prefs = inject(PhunkPreferencesService);

  /** Interface strings in the current language (see i18n/ui.en.ts). */
  t(key: string, params?: Record<string, string | number>): string {
    return this.prefs.t(key, params);
  }


  private readonly spriteSvc = inject(SpriteService);

  connected$ = this.store.select(appStateSelectors.selectConnected);
  walletAddress$ = this.store.select(appStateSelectors.selectWalletAddress);

  auction = signal<AuctionData | null>(null);
  phunkImage = signal<string>('');
  phunkTokenId = signal<number>(0);
  phunkSlug = signal<string>('');
  /** Collection of the last item this page showed. Remembered (and read by the boot
   *  script in index.mainnet.html) so a reload paints that collection's theme from the
   *  first frame, instead of flipping colours once the chain read returns. */
  lastSlug = signal<string>(readAuctionSlug());
  /** The live item's collection, or the remembered one until the live item loads. */
  displaySlug = computed(() => this.phunkSlug() || this.lastSlug());
  spooky = computed(() => this.displaySlug() === 'phunklloween');
  phunkSha = signal<string>('');
  collectionName = signal<string>('');
  poolSize = signal<number>(0);
  reservePrice = signal<string>('0');
  minBidIncrement = signal<number>(10);
  bids = signal<AuctionBidEvent[]>([]);
  auctionEnded = signal(false);
  loading = signal(true);
  errorMessage = signal('');
  txPending = signal(false);
  txHash = signal<string>('');

  // ─── Buy-now (two tiers) ────────────────────────────────────────────────────
  // Tier 1 = Missing/Dysto (buyNow, ~0.267, RIGHT). Tier 2 = EthsRocks (buyNow2, ~0.167, LEFT).
  // Live = enabled on-chain AND bundle root matches; proof present => eligible. Independent buttons.
  buyNow1Live = signal(false);
  buyNow1PriceEth = signal<string>('0');
  buyNow1Proof = signal<string[] | null>(null);
  buyNow1Eligible = computed(() => !!this.buyNow1Proof());
  buyNow2Live = signal(false);
  buyNow2PriceEth = signal<string>('0');
  buyNow2Proof = signal<string[] | null>(null);
  buyNow2Eligible = computed(() => !!this.buyNow2Proof());
  updating = signal(false);

  settledAuctions = signal<SettledAuction[]>([]);
  viewingAuctionId = signal<number | null>(null);
  maxAuctionId = signal<number>(0);
  isHistorical = signal(false);

  /** Stores the live (current) auction entry for the slider */
  liveAuctionEntry = signal<SettledAuction | null>(null);

  /** Settled auctions (oldest→newest) + live auction at end (right) */
  allAuctions = computed(() => {
    const settled = [...this.settledAuctions()].reverse();
    const live = this.liveAuctionEntry();

    if (!live) return settled;

    return [...settled.filter(s => s.auctionId !== live.auctionId), live];
  });

  canGoPrev = computed(() => {
    const viewing = this.viewingAuctionId();
    if (viewing !== null) return viewing > 0;
    return this.maxAuctionId() > 0;
  });

  canGoNext = computed(() => {
    const viewing = this.viewingAuctionId();
    if (viewing === null) return false;
    return viewing < this.maxAuctionId();
  });

  bgColor = signal<string>('');
  accentColor = signal<string>('');

  staticUrl = environment.staticUrl;
  explorerUrl = environment.explorerUrl;
  /** The Ethscriptions auction house contract (for the about section's link). */
  get auctionAddress(): string { return this.auctionSvc.address; }

  isAdmin = signal(false);

  // Auction 2 swap state
  isAuction2 = false;
  auction2Address = '0x2132622FF3178EF2574aF25D8EFdf94D6b7cc630' as `0x${string}`;
  poolItems = signal<any[]>([]);
  ownedV67Items = signal<any[]>([]);
  selectedV67: any = null;
  pendingSwapDeposit = signal<any>(null);
  pickedSwapItem = signal<any>(null);
  swapTxPending = signal(false);
  swapCooldownReady = signal(false);
  swapCooldownMessage = signal(this.t('auctionWaitingConfirmation'));
  private merkleTree: string[][] = [];
  private get rpcClient() { return this.web3Svc.l1Client; }

  // Pool and owned-item tiles render through app-phunk-image, which resolves the
  // sha against the sprite sheets itself, so no URL is built here any more.

  selectV67(item: any) {
    this.selectedV67 = this.selectedV67?.hashId === item.hashId ? null : item;
  }

  onPoolItemClick(item: any) {
    if (this.pendingSwapDeposit()) {
      this.pickedSwapItem.set(this.pickedSwapItem()?.hashId === item.hashId ? null : item);
    }
  }

  async loadAuction2Pool() {
    // Pool items = items owned by the auction 2 contract
    const { data } = await supabase
      .from('ethscriptions')
      .select('hashId,sha,tokenId')
      .eq('slug', 'cryptophunksv67')
      .eq('owner', this.auction2Address.toLowerCase())
      .order('tokenId')
      .limit(500);
    this.poolItems.set(data || []);

    // Load user's owned v67 items
    const address = await firstValueFrom(this.store.select(appStateSelectors.selectWalletAddress));
    if (address) {
      const { data: owned } = await supabase
        .from('ethscriptions')
        .select('hashId,sha,tokenId')
        .eq('slug', 'cryptophunksv67')
        .eq('owner', address.toLowerCase())
        .order('tokenId')
        .limit(200);
      this.ownedV67Items.set(owned || []);
    }

    // Restore pending deposit
    const saved = localStorage.getItem('auction2_pending_swap');
    if (saved) {
      try {
        const item = JSON.parse(saved);
        this.pendingSwapDeposit.set(item);
        this.pollSwapCooldown(item);
      } catch {}
    }
  }

  private async getWallet() {
    try {
      const chainId = getChainId(this.web3Svc.config);
      return await getWalletClient(this.web3Svc.config, { chainId });
    } catch {
      await reconnect(this.web3Svc.config);
      const chainId = getChainId(this.web3Svc.config);
      return await getWalletClient(this.web3Svc.config, { chainId });
    }
  }

  async onDepositForSwap() {
    const item = this.selectedV67;
    if (!item || this.swapTxPending()) return;
    this.swapTxPending.set(true);
    try {
      const walletClient = await this.getWallet();
      await walletClient.sendTransaction({
        to: this.auction2Address,
        data: item.hashId as `0x${string}`,
        chain: walletClient.chain,
      });
      this.pendingSwapDeposit.set(item);
      localStorage.setItem('auction2_pending_swap', JSON.stringify(item));
      this.pollSwapCooldown(item);
    } catch (e) {
      console.error('Deposit failed:', e);
    } finally {
      this.swapTxPending.set(false);
    }
  }

  async pollSwapCooldown(item: any) {
    const address = await firstValueFrom(this.store.select(appStateSelectors.selectWalletAddress));
    if (!address) return;
    clearInterval(this.swapPoll);
    const poll = this.swapPoll = setInterval(async () => {
      if (document.hidden) return;   // nobody's looking: wait for them to come back
      try {
        const stored = await this.rpcClient.readContract({
          address: this.auction2Address, abi: AUCTION_SWAP_ABI,
          functionName: 'userEthscriptionPossiblyStored',
          args: [address as `0x${string}`, item.hashId as `0x${string}`],
        });
        if (!stored) {
          this.swapCooldownMessage.set(this.t('auctionDepositNotConfirmed'));
          return;
        }
        const blocks = await this.rpcClient.readContract({
          address: this.auction2Address, abi: AUCTION_SWAP_ABI,
          functionName: 'blocksRemainingUntilValidTransfer',
          args: [address as `0x${string}`, item.hashId as `0x${string}`],
        });
        if (Number(blocks) === 0) {
          this.swapCooldownReady.set(true);
          this.swapCooldownMessage.set(this.t('auctionReadyToSwap'));
          clearInterval(poll);
        } else {
          this.swapCooldownMessage.set(this.t('auctionBlocksRemaining', { n: Number(blocks) }));
        }
      } catch {}
    }, 12000);
  }

  async onCompleteAuctionSwap() {
    const item = this.pendingSwapDeposit();
    const picked = this.pickedSwapItem();
    if (!item || !picked || this.swapTxPending()) return;
    this.swapTxPending.set(true);
    try {
      await this.ensureMerkleTree();
      const proof = this.getMerkleProof(item.hashId);
      const swapFee = await this.rpcClient.readContract({
        address: this.auction2Address, abi: AUCTION_SWAP_ABI, functionName: 'swapFee',
      });
      const walletClient = await this.getWallet();
      const hash = await walletClient.writeContract({
        address: this.auction2Address,
        abi: AUCTION_SWAP_ABI,
        functionName: 'swap',
        args: [item.hashId as `0x${string}`, picked.hashId as `0x${string}`, proof as `0x${string}`[]],
        value: swapFee as bigint,
        chain: walletClient.chain,
      });
      await this.rpcClient.waitForTransactionReceipt({ hash });
      this.pendingSwapDeposit.set(null);
      this.pickedSwapItem.set(null);
      this.selectedV67 = null;
      this.swapCooldownReady.set(false);
      localStorage.removeItem('auction2_pending_swap');
      await this.loadAuction2Pool();
    } catch (e) {
      console.error('Swap failed:', e);
    } finally {
      this.swapTxPending.set(false);
    }
  }

  async onCancelSwap() {
    const item = this.pendingSwapDeposit();
    if (!item) {
      this.pickedSwapItem.set(null);
      return;
    }
    this.swapTxPending.set(true);
    try {
      const walletClient = await this.getWallet();
      const hash = await walletClient.writeContract({
        address: this.auction2Address,
        abi: AUCTION_SWAP_ABI,
        functionName: 'cancelSwapDeposit',
        args: [item.hashId as `0x${string}`],
        chain: walletClient.chain,
      });
      await this.rpcClient.waitForTransactionReceipt({ hash });
      this.pendingSwapDeposit.set(null);
      this.pickedSwapItem.set(null);
      this.swapCooldownReady.set(false);
      localStorage.removeItem('auction2_pending_swap');
    } catch (e) {
      console.error('Cancel failed:', e);
    } finally {
      this.swapTxPending.set(false);
    }
  }

  private async ensureMerkleTree() {
    if (this.merkleTree.length) return;
    const hashIds: string[] = [];
    let offset = 0;
    while (true) {
      const { data } = await supabase
        .from('ethscriptions')
        .select('hashId')
        .eq('slug', 'cryptophunksv67')
        .order('tokenId')
        .range(offset, offset + 999);
      if (!data?.length) break;
      hashIds.push(...data.map((d: any) => d.hashId.toLowerCase()));
      if (data.length < 1000) break;
      offset += 1000;
    }
    let layer = [...hashIds].sort();
    this.merkleTree = [layer];
    while (layer.length > 1) {
      const next: string[] = [];
      for (let i = 0; i < layer.length; i += 2) {
        if (i + 1 < layer.length) {
          const [a, b] = layer[i] < layer[i + 1] ? [layer[i], layer[i + 1]] : [layer[i + 1], layer[i]];
          next.push(keccak256(encodePacked(['bytes32', 'bytes32'], [a as `0x${string}`, b as `0x${string}`])));
        } else {
          next.push(layer[i]);
        }
      }
      this.merkleTree.push(next);
      layer = next;
    }
  }

  private getMerkleProof(hashId: string): string[] {
    const leaf = hashId.toLowerCase();
    let idx = this.merkleTree[0].indexOf(leaf);
    if (idx === -1) return [];
    const proof: string[] = [];
    for (let level = 0; level < this.merkleTree.length - 1; level++) {
      const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
      if (siblingIdx < this.merkleTree[level].length) proof.push(this.merkleTree[level][siblingIdx]);
      idx = Math.floor(idx / 2);
    }
    return proof;
  }

  private pollInterval: any;
  /** the swap cooldown check, one at a time and stopped when the page closes */
  private swapPoll: any;
  private adminSub?: { unsubscribe(): void };
  private realtimeChannel: any;
  private walletSub?: { unsubscribe(): void };
  private headerCollectionSub?: { unsubscribe(): void };

  constructor(
    private store: Store<GlobalState>,
    private auctionSvc: AuctionService,
    public web3Svc: Web3Service,
    private route: ActivatedRoute,
    private buyNowWl: BuyNowWhitelistService,
    private themeSvc: ThemeService,
  ) {
    // The Auction House trades ETHSCRIPTIONS, so it uses the default lime (#c3ff00) theme — NOT the
    // v67 blue — with one exception: Phunklloween items bring their purple page and orange
    // header. Set synchronously from the remembered slug so arriving from a blue v67 market
    // page doesn't carry over, and a Phunklloween auction never flashes lime first.
    this.themeSvc.setActiveCollection(this.spooky() ? 'phunklloween' : '');

    // The header's collection switcher and the theme follow the item under the hammer,
    // so a Phunklloween auction reads "Phunklloween" up there, not the last market visited.
    this.headerCollectionSub = combineLatest([
      toObservable(this.displaySlug),
      this.store.select(dataStateSelectors.selectCollections),
    ]).subscribe(([slug, collections]) => {
      const collection = slug && collections?.find((c) => c.slug === slug);
      if (this.left) return;   // left the page: never repaint the one the visitor went to
      if (collection) this.store.dispatch(dataStateActions.setActiveCollection({ activeCollection: { ...collection } }));
      this.themeSvc.setActiveCollection(slug === 'phunklloween' ? slug : '');
      const live = this.phunkSlug();
      if (live && live !== this.lastSlug()) {
        this.lastSlug.set(live);
        try { localStorage.setItem(AUCTION_SLUG_KEY, live); } catch { /* private mode: cosmetic only */ }
      }
    });

    // Check for address override from route data (auction house 2)
    const overrideAddress = this.route.snapshot.data['auctionAddress'];
    if (overrideAddress) {
      this.auctionSvc.setAddress(overrideAddress);
      this.isAuction2 = true;
      this.loadAuction2Pool();
    } else {
      this.auctionSvc.setAddress('');
    }

    // Check admin now and whenever the wallet changes (this emits the current one straight away,
    // and again once a remembered wallet is restored); dropped when the page closes
    this.adminSub = this.store.select(appStateSelectors.selectWalletAddress)
      .pipe(distinctUntilChanged()).subscribe(() => this.checkAdmin());
  }

  onMainImageLoad(event: Event) {
    const img = event.target as HTMLImageElement;
    try {
      const tmp = document.createElement('canvas');
      tmp.width = img.naturalWidth;
      tmp.height = img.naturalHeight;
      const tmpCtx = tmp.getContext('2d', { willReadFrequently: true })!;
      tmpCtx.drawImage(img, 0, 0);

      const bgPixel = tmpCtx.getImageData(0, 0, 1, 1).data;
      this.bgColor.set(`${bgPixel[0]}, ${bgPixel[1]}, ${bgPixel[2]}`);

      const imageData = tmpCtx.getImageData(0, 0, img.naturalWidth, img.naturalHeight);
      const accent = this.findAccentColor(imageData.data, bgPixel[0], bgPixel[1], bgPixel[2]);
      this.accentColor.set(accent);
    } catch {
      this.bgColor.set('');
      this.accentColor.set('');
    }
  }

  private findAccentColor(pixels: Uint8ClampedArray, bgR: number, bgG: number, bgB: number): string {
    const colorMap = new Map<string, { r: number; g: number; b: number; count: number; sat: number }>();

    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2], a = pixels[i + 3];

      if (a < 128) continue;
      if (Math.abs(r - bgR) < 15 && Math.abs(g - bgG) < 15 && Math.abs(b - bgB) < 15) continue;
      if (r < 30 && g < 30 && b < 30) continue;
      if (r > 230 && g > 230 && b > 230) continue;

      const key = `${r},${g},${b}`;
      const existing = colorMap.get(key);
      if (existing) {
        existing.count++;
      } else {
        const max = Math.max(r, g, b) / 255;
        const min = Math.min(r, g, b) / 255;
        const l = (max + min) / 2;
        const sat = max === min ? 0 : (l <= 0.5 ? (max - min) / (max + min) : (max - min) / (2 - max - min));
        colorMap.set(key, { r, g, b, count: 1, sat });
      }
    }

    let bestR = 0, bestG = 0, bestB = 0, bestScore = -1;

    for (const [, c] of colorMap) {
      if (c.count < 3) continue;
      const score = c.sat * Math.log(c.count + 1);
      if (score > bestScore) {
        bestR = c.r; bestG = c.g; bestB = c.b;
        bestScore = score;
      }
    }

    if (bestScore < 0) return '';
    return `${bestR}, ${bestG}, ${bestB}`;
  }

  async ngOnInit() {
    try {
      await this.loadAuction();
      this.loadSettledAuctions();
      await this.refreshBuyNow();
    } catch (err) {
      console.error('Auction init failed:', err);
    } finally {
      this.loading.set(false);
    }

    // Eligibility is per-wallet, so re-resolve the proof whenever the connected account changes.
    this.walletSub = this.walletAddress$.subscribe(() => { this.refreshBuyNow(); });

    // crawlers get the page as it loaded, without the live feed or the poll; so does everyone
    // between auctions (nothing to follow)
    if (IS_BOT || !AUCTIONS_LIVE) return;

    // Realtime: refresh from DB immediately when a new bid lands
    this.realtimeChannel = supabase
      .channel('auction_bids_live')
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'auctionBids' + suffix,
      }, () => {
        if (!this.isHistorical()) {
          this.updating.set(true);
          this.refreshAuctionFromDB().finally(() => this.updating.set(false));
          // A bid closes the buy-now window on-chain — reflect that immediately.
          this.refreshBuyNow();
        }
      })
      .subscribe();

    // Fallback poll — tightens to 10s in last 5 minutes, otherwise 30s
    const schedulePoll = () => {
      const timeLeft = (this.auction()?.endTime ?? 0) * 1000 - Date.now();
      const delay = !this.auctionEnded() && timeLeft < 5 * 60 * 1000 && timeLeft > 0 ? 10_000 : 30_000;
      this.pollInterval = setTimeout(async () => {
        // no live auction (the last one ended and was settled): nothing can change until a new one is
        // started, so stop; a visitor sees it on their next load
        // (a past auction on screen, or a failed read, isn't that: keep going)
        const a = this.auction();
        if (a && !this.isHistorical() && a.settled && this.auctionEnded()) return;
        // a hidden tab skips the read and checks again later
        if (!this.isHistorical() && !document.hidden) {
          const prevHashId = this.auction()?.hashId;
          await this.refreshAuctionFromDB();
          const nextHashId = this.auction()?.hashId;
          // New auction started — do a full reload to get new phunk image/name
          if (prevHashId && nextHashId && prevHashId !== nextHashId) {
            await this.loadAuction();
          }
        }
        schedulePoll();
      }, delay);
    };
    schedulePoll();
  }

  private left = false;
  ngOnDestroy() {
    this.left = true;
    clearTimeout(this.pollInterval);
    clearInterval(this.swapPoll);
    this.adminSub?.unsubscribe();
    if (this.realtimeChannel) supabase.removeChannel(this.realtimeChannel);
    this.walletSub?.unsubscribe();
    this.headerCollectionSub?.unsubscribe();
  }

  async loadAuction() {
    try {
      // Ethscriptions auctions are off (AUCTIONS_LIVE): show the last auction from the DB only, no RPC.
      // The ERC-721 auction is the only one that reads the chain while this side is idle.
      let auctionData: AuctionData, poolSizeRaw: bigint | number = 0n, globalReserve = 0n, minBidInc = this.minBidIncrement();
      if (AUCTIONS_LIVE) {
        ({ auction: auctionData, poolSize: poolSizeRaw, reservePrice: globalReserve, minBidIncrement: minBidInc } = await this.auctionSvc.getInitialData());
      } else {
        // the open auction, else the last one (settled): never a blank page while the house is idle
        const fromDb = (await this.auctionSvc.getCurrentAuctionFromDB()) ?? (await this.auctionSvc.getCurrentAuctionFromDB(true));
        if (!fromDb) return;
        auctionData = fromDb;
      }

      this.auction.set(auctionData);
      this.poolSize.set(Number(poolSizeRaw));
      this.minBidIncrement.set(minBidInc);
      this.maxAuctionId.set(auctionData.auctionId);

      if (auctionData.startTime > 0) {
        this.auctionEnded.set(Date.now() >= auctionData.endTime * 1000);
      }

      const hasHashId = auctionData.hashId && auctionData.hashId !== '0x0000000000000000000000000000000000000000000000000000000000000000';

      if (hasHashId) {
        // Load image/reserve first (fast), then bid history separately so it can't block.
        const [itemReserve, eth] = await Promise.all([
          AUCTIONS_LIVE ? this.auctionSvc.getItemReservePrice(auctionData.hashId) : Promise.resolve(0n),
          this.auctionSvc.getEthscriptionByHashId(auctionData.hashId),
        ]);

        this.reservePrice.set(formatEther(itemReserve > 0n ? itemReserve : globalReserve));

        // Bids load independently — DB-only now, won't hammer RPC.
        this.auctionSvc.getBidHistory(auctionData.auctionId).then(h => this.bids.set(h)).catch(() => {});

        if (eth) {
          // Sprite-backed data URL where the art is packed, the plain file URL
          // otherwise. Data URLs are same-origin, so the colour sampling this
          // image feeds still works.
          const img = await this.spriteSvc.url(eth.sha);
          this.phunkImage.set(img);
          this.phunkTokenId.set(eth.tokenId);
          this.phunkSlug.set(eth.slug);
          this.phunkSha.set(eth.sha);

          this.liveAuctionEntry.set({
            auctionId: auctionData.auctionId,
            hashId: auctionData.hashId,
            winner: auctionData.bidder || '',
            amount: auctionData.amount ?? 0n,
            imageUrl: img,
            tokenId: eth.tokenId,
            slug: eth.slug,
            settledTimestamp: auctionData.startTime,
          });

          const name = await this.auctionSvc.getCollectionName(eth.slug);
          this.collectionName.set(name);
        }
      } else {
        this.reservePrice.set(formatEther(globalReserve));
      }
    } catch (err) {
      console.error('Failed to load auction:', err);
    }
  }

  async refreshAuctionFromDB(): Promise<void> {
    try {
      // Always use RPC as source of truth — DB can have stale amount/bidder
      let updated: AuctionData | null = null;
      try { updated = await this.auctionSvc.getAuction(); } catch {}
      if (!updated) updated = (await this.auctionSvc.getCurrentAuctionFromDB()) ?? (await this.auctionSvc.getCurrentAuctionFromDB(true));
      if (!updated) return;
      // a chain read of an idle house is all zeros: keep the last auction on screen instead
      if (!AUCTIONS_LIVE && (!updated.hashId || /^0x0+$/.test(updated.hashId)) && this.auction()?.hashId) return;
      const prev = this.auction();
      this.auction.set(updated);
      if (updated.startTime > 0) {
        this.auctionEnded.set(Date.now() >= updated.endTime * 1000);
      }
      // New auction started — reset ended state
      if (prev && updated.auctionId !== prev.auctionId) {
        this.auctionEnded.set(false);
      }
      this.auctionSvc.getBidHistory(updated.auctionId).then(h => this.bids.set(h)).catch(() => {});
    } catch (err) {
      console.error('Failed to refresh auction:', err);
    }
  }

  /** the settled auctions have been read once (until then the history doesn't say it's empty) */
  settledLoaded = signal(false);

  async loadSettledAuctions() {
    try {
      const settled = await this.auctionSvc.getSettledAuctions();
      this.settledAuctions.set(settled);
    } finally {
      this.settledLoaded.set(true);
    }
  }

  async loadHistoricalAuction(auctionId: number) {
    this.isHistorical.set(true);
    this.viewingAuctionId.set(auctionId);
    this.errorMessage.set('');
    this.txHash.set('');

    try {
      const [created, settled] = await Promise.all([
        this.auctionSvc.getAuctionCreatedEvent(auctionId),
        this.auctionSvc.getAuctionSettledEvent(auctionId),
      ]);

      if (!created) return;

      const auctionData: AuctionData = {
        hashId: created.hashId,
        amount: settled?.amount ?? 0n,
        startTime: created.startTime,
        endTime: created.endTime,
        bidder: settled?.winner ?? '',
        settled: true,
        auctionId,
      };

      this.auction.set(auctionData);
      this.auctionEnded.set(true);

      // Fetch reserve, ethscription, and bids in parallel
      const [globalReserve, itemReserve, eth, bidHistory] = await Promise.all([
        this.auctionSvc.getReservePrice(),
        this.auctionSvc.getItemReservePrice(created.hashId),
        this.auctionSvc.getEthscriptionByHashId(created.hashId),
        this.auctionSvc.getBidHistory(auctionId),
      ]);

      this.reservePrice.set(formatEther(itemReserve > 0n ? itemReserve : globalReserve));
      this.bids.set(bidHistory);

      if (eth) {
        this.phunkImage.set(await this.spriteSvc.url(eth.sha));
        this.phunkTokenId.set(eth.tokenId);
        this.phunkSlug.set(eth.slug);
        this.phunkSha.set(eth.sha);

        const name = await this.auctionSvc.getCollectionName(eth.slug);
        this.collectionName.set(name);
      }
    } catch (err) {
      console.error('Failed to load historical auction:', err);
    }
  }

  async prevAuction() {
    const current = this.viewingAuctionId() ?? this.maxAuctionId();
    if (current <= 0) return;
    await this.loadHistoricalAuction(current - 1);
  }

  async nextAuction() {
    const current = this.viewingAuctionId();
    if (current === null) return;

    if (current + 1 >= this.maxAuctionId()) {
      // Go back to live auction
      this.isHistorical.set(false);
      this.viewingAuctionId.set(null);
      await this.loadAuction();
    } else {
      await this.loadHistoricalAuction(current + 1);
    }
  }

  navigateToAuction(auctionId: number) {
    if (auctionId === this.maxAuctionId()) {
      this.isHistorical.set(false);
      this.viewingAuctionId.set(null);
      this.loadAuction();
    } else {
      this.loadHistoricalAuction(auctionId);
    }
  }

  handleTimerEvent(event: any) {
    if (event.left <= 0 && this.auction()?.startTime) {
      this.auctionEnded.set(true);
    }
  }

  get hasActiveAuction(): boolean {
    const a = this.auction();
    return !!a && a.startTime > 0;
  }

  async onPlaceBid(bidVal: string) {
    const connected = await firstValueFrom(this.connected$);
    if (!connected) {
      this.web3Svc.connect();
      return;
    }

    if (!bidVal || Number(bidVal) <= 0) {
      this.errorMessage.set(this.t('auctionEnterBid'));
      return;
    }

    this.errorMessage.set('');
    this.txPending.set(true);
    this.txHash.set('');

    try {
      const hash = await this.auctionSvc.createBid(bidVal);
      if (hash) {
        this.txHash.set(hash);
        await this.web3Svc.pollReceipt(hash);
        this.txHash.set('');
        await this.loadAuction();
      }
    } catch (err: any) {
      this.errorMessage.set(err?.shortMessage || err?.message || this.t('auctionBidFailed'));
    } finally {
      this.txPending.set(false);
    }
  }

  /**
   * Refresh buy-now state. Gate on the CONTRACT's config, not the bundled snapshot: the owner can
   * flip buyNowEnabled or rotate the root at any time, and a stale bundle would otherwise offer a
   * button whose transaction is guaranteed to revert.
   */
  async refreshBuyNow() {
    try {
      const address = await firstValueFrom(this.walletAddress$);
      // No RPC on refresh: the two tier prices are fixed constants and eligibility is the bundled
      // whitelist (fetched once, cached). The contract still re-verifies the proof + exact price on
      // buy, and doBuyNow reads the live price only when actually purchasing. A wallet in both tiers
      // sees both buttons (EthsRocks left, Missing/Dysto right).
      const [p1, p2] = await Promise.all([
        this.buyNowWl.proofFor(1, address),
        this.buyNowWl.proofFor(2, address),
      ]);
      // Lowest-only: EthsRocks (tier 2 @ 0.167) is cheaper than Missing/Dysto (tier 1 @ 0.267), so a
      // wallet eligible for BOTH sees just the 0.167 button; tier 1 shows only when not in tier 2.
      const showT1 = !!p1 && !p2;
      this.buyNow1Proof.set(showT1 ? p1 : null);
      this.buyNow1Live.set(false);   // retired on-chain (V7) — never offer it
      this.buyNow1PriceEth.set(BUYNOW_TIER1_ETH);

      this.buyNow2Proof.set(p2);
      this.buyNow2Live.set(false);   // retired on-chain (V7) — never offer it
      this.buyNow2PriceEth.set(BUYNOW_TIER2_ETH);
    } catch {
      this.buyNow1Live.set(false); this.buyNow1Proof.set(null);
      this.buyNow2Live.set(false); this.buyNow2Proof.set(null);
    }
  }

  onBuyNow1() { this.doBuyNow(1); }
  onBuyNow2() { this.doBuyNow(2); }

  private async doBuyNow(tier: 1 | 2): Promise<void> {
    const connected = await firstValueFrom(this.connected$);
    if (!connected) {
      this.web3Svc.connect();
      return;
    }

    // Re-read on-chain immediately before sending: a bid landing in the interim closes the
    // buy-now window, and the contract would revert with "Auction already has a bid".
    await this.refreshBuyNow();
    const proof = tier === 1 ? this.buyNow1Proof() : this.buyNow2Proof();
    const live = tier === 1 ? this.buyNow1Live() : this.buyNow2Live();
    if (!live || !proof) {
      this.errorMessage.set(this.t('auctionBuyNowUnavailable'));
      return;
    }

    this.errorMessage.set('');
    this.txPending.set(true);
    this.txHash.set('');

    try {
      const cfg = tier === 1 ? await this.auctionSvc.getBuyNowConfig() : await this.auctionSvc.getBuyNow2Config();
      const hash = tier === 1
        ? await this.auctionSvc.buyNow(proof, cfg.price)
        : await this.auctionSvc.buyNow2(proof, cfg.price);
      if (hash) {
        this.txHash.set(hash);
        await this.web3Svc.pollReceipt(hash);
        this.txHash.set('');
        await this.loadAuction();
        await this.refreshBuyNow();
      }
    } catch (err: any) {
      this.errorMessage.set(err?.shortMessage || err?.message || this.t('auctionBuyNowFailed'));
    } finally {
      this.txPending.set(false);
    }
  }

  async onSettle() {
    const connected = await firstValueFrom(this.connected$);
    if (!connected) {
      this.web3Svc.connect();
      return;
    }

    this.errorMessage.set('');
    this.txPending.set(true);
    this.txHash.set('');

    try {
      const hash = await this.auctionSvc.settleAndCreate();
      if (hash) {
        this.txHash.set(hash);
        await this.web3Svc.pollReceipt(hash);
        this.txHash.set('');

        // Optimistically add just-settled auction to history before DB catches up
        const current = this.auction();
        if (current && this.phunkImage()) {
          const justSettled = {
            auctionId: current.auctionId,
            hashId: current.hashId,
            winner: current.bidder,
            amount: current.amount,
            imageUrl: this.phunkImage(),
            tokenId: this.phunkTokenId(),
            slug: this.phunkSlug(),
            settledTimestamp: Math.floor(Date.now() / 1000),
          };
          this.settledAuctions.update(prev =>
            [justSettled, ...prev.filter(s => s.auctionId !== justSettled.auctionId)]
          );
        }

        // Reset phunk data so new auction loads clean
        this.phunkImage.set('');
        this.phunkTokenId.set(0);
        this.phunkSlug.set('');
        this.phunkSha.set('');
        this.liveAuctionEntry.set(null);
        this.bids.set([]);
        this.auctionEnded.set(false);

        await this.loadAuction();

        // Refresh settled list from DB in background
        this.loadSettledAuctions();
      }
    } catch (err: any) {
      this.errorMessage.set(err?.shortMessage || err?.message || this.t('auctionSettleFailed'));
    } finally {
      this.txPending.set(false);
    }
  }

  async checkAdmin() {
    try {
      const address = await firstValueFrom(this.store.select(appStateSelectors.selectWalletAddress));
      if (!address) { this.isAdmin.set(false); return; }
      const owner = await this.auctionSvc.getOwner();
      this.isAdmin.set(owner === address.toLowerCase());
    } catch {
      this.isAdmin.set(false);
    }
  }

  async onWithdrawAllFromPool() {
    const items = this.poolItems();
    if (!items.length || this.swapTxPending()) return;
    this.swapTxPending.set(true);
    this.errorMessage.set('');
    try {
      const hashIds = items.map(i => i.hashId as `0x${string}`);
      const hash = await this.auctionSvc.withdrawFromPoolBatch(hashIds);
      if (hash) {
        this.txHash.set(hash);
        await this.web3Svc.pollReceipt(hash);
        this.txHash.set('');
        await this.loadAuction2Pool();
      }
    } catch (err: any) {
      this.errorMessage.set(err?.shortMessage || err?.message || this.t('withdrawFailed'));
    } finally {
      this.swapTxPending.set(false);
    }
  }

  closeError() {
    this.errorMessage.set('');
  }
}
