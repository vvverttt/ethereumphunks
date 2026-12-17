import { inject, Injectable, NgZone, signal } from '@angular/core';

import { Store } from '@ngrx/store';

import { environment } from 'src/environments/environment';

import { GlobalState } from '@/models/global-state';
import { Phunk } from '@/models/db';

import { Observable, catchError, firstValueFrom, map, of, tap } from 'rxjs';

// L1
import { DystoLabzMarketABI as EtherPhunksMarketABI } from '@/abi/DystoLabzMarket';
import { EtherPhunksMarketV3ABI } from '@/abi/EtherPhunksMarketV3';
import { QuantumPhunksMarketABI } from '@/abi/QuantumPhunksMarket';
import { ERC721C_CONTRACT_SETS } from '@/constants/erc721c';
import { PointsABI } from '@/abi/Points';
import { IS_BOT } from '@/utils/is-bot';

// Evolve
import { EtherPhunksEvolveABI } from '@/abi/EtherPhunksEvolve';

// L2
import { EtherPhunksNftMarketABI } from '@/abi/EtherPhunksNftMarket';
import { EtherPhunksBridgeL2ABI } from '@/abi/EtherPhunksBridgeL2';

import { http, createConfig, createStorage, Config, watchAccount, getPublicClient, getAccount, disconnect, getChainId, getWalletClient, GetWalletClientReturnType, GetAccountReturnType, connect as wagmiConnect, reconnect, switchChain } from '@wagmi/core';
import { walletConnect, injected } from '@wagmi/connectors';

import * as appStateActions from '@/state/actions/app-state.actions';

import { Chain, mainnet, sepolia } from 'viem/chains';
import { magma } from '@/constants/magmaChain';

import { PublicClient, TransactionReceipt, WatchBlockNumberReturnType, createPublicClient, decodeFunctionData, encodeFunctionData, fallback, formatEther, isAddress, keccak256, parseEther, stringToBytes, toHex, zeroAddress } from 'viem';

import { selectIsBanned } from '@/state/selectors/app-state.selectors';
// Keyless public endpoints. The keyed Alchemy/Ankr endpoints sit behind our own /rpc proxy
// (environment.rpcHttpProvider) so no key ships in the bundle.
// 1rpc.io is out of free quota and LlamaRPC is down (Cloudflare 525) as of 2026-12-02; both replaced.
const PUBLIC_RPCS = ['https://eth.drpc.org', 'https://rpc.mevblocker.io', 'https://eth.blockrazor.xyz', 'https://gateway.tenderly.co/public/mainnet'];
/** each url once, in order: several env slots can point at the same proxy */
const uniqueUrls = (urls: string[]) => [...new Set(urls.filter(Boolean))];

const marketAddress = environment.marketAddress;

// Minimal ERC-721 approval ABI (QuantumPhunks market is approval-based, not escrow).
const ERC721_APPROVAL_ABI = [
  { type: 'function', name: 'setApprovalForAll', stateMutability: 'nonpayable', inputs: [{ name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }], outputs: [] },
  { type: 'function', name: 'isApprovedForAll', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }, { name: 'operator', type: 'address' }], outputs: [{ type: 'bool' }] },
] as const;
const ERC721_TRANSFER_ABI = [
  { type: 'function', name: 'transferFrom', stateMutability: 'nonpayable', inputs: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'tokenId', type: 'uint256' }], outputs: [] },
] as const;
/** The ERC-721 auction house. A plain transfer to it strands the piece (it only auctions what comes in through
 *  deposit/queue), so transfers there are refused and offered as "add to auction" instead. */
export const AUCTION_HOUSE_721 = '0xE3C8d1cf63456535Ad41E47932AF1Fe1708E84C2';
const AUCTION_HOUSE_V67_NFT = '0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3';
const AUCTION_HOUSE_ADD_ABI = [
  { type: 'function', name: 'guardian', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'collectionAllowed', stateMutability: 'view', inputs: [{ name: 'collection', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'setCollectionAllowed', stateMutability: 'nonpayable', inputs: [{ name: 'collection', type: 'address' }, { name: 'allowed', type: 'bool' }], outputs: [] },
  { type: 'function', name: 'deposit', stateMutability: 'nonpayable', inputs: [{ name: 'ids', type: 'uint256[]' }], outputs: [] },
  { type: 'function', name: 'queue', stateMutability: 'nonpayable', inputs: [{ name: 'collection', type: 'address' }, { name: 'ids', type: 'uint256[]' }, { name: 'durations', type: 'uint32[]' }], outputs: [] },
] as const;
/** OG market (0xd341…, MarketV2_2) purchase entry point: names each seller. Verified in its bytecode (0x67b3cba7). */
const OG_MARKET_BUY_ABI = [
  { type: 'function', name: 'batchBuyPhunksFromOwners', stateMutability: 'payable', inputs: [{ name: 'sellers', type: 'address[]' }, { name: 'phunkIds', type: 'bytes32[]' }, { name: 'minSalePricesInWei', type: 'uint256[]' }], outputs: [] },
] as const;
const oldMarketAddresses: string[] = (environment as any).oldMarketAddresses || [];
const oldMarketAddressSet = new Set(oldMarketAddresses.map((a) => a.toLowerCase()));
const ogSlugs: string[] = (environment as any).ogSlugs || [];
const evolveAddress: string = (environment as any).evolveAddress || '';
const evolvePairs: Record<string, string> = (environment as any).evolvePairs || {};
const marketAddressL2 = environment.marketAddressL2;
const pointsAddress = environment.pointsAddress;
/** ENS names kept in the browser for a day */
const ENS_CACHE_KEY = 'ens-names';
const ENS_TTL_MS = 7 * 24 * 3600_000;   // names rarely change: a week
const bridgeAddressL2 = environment.bridgeAddressL2;
const receiptRpcUrl = ((environment as any).receiptRpcUrl || environment.rpcHttpProvider) as string;
const frontendBackupRpcUrl = ((environment as any).frontendBackupRpcUrl || '') as string;
const relayRpcUrl = `${environment.relayUrl}/rpc`;

const projectId = 'fb5073eb31498f38d17c73bcabc03255';

const metadata = {
  name: 'QuantumPhunks Market',
  description: 'QuantumPhunks Marketplace',
  url: typeof window !== 'undefined' ? window.location.origin : 'https://etherphunks.eth.limo',
  icons: ['https://etherphunks.eth.limo/favicon.ico']
};

@Injectable({
  providedIn: 'root'
})

export class Web3Service {


  maxCooldown = 4;
  web3Connecting: boolean = false;
  connectedState!: Observable<any>;

  l1Client!: PublicClient;
  l1PollingClient!: PublicClient;
  l1ReceiptClient!: PublicClient;
  l1DedicatedClient!: PublicClient; // Lottery + auction reads
  l2Client!: PublicClient;

  config!: Config;
  connectionReady!: Promise<any>;
  connectDialogOpen = signal(false);

  // EIP-6963 discovered wallets: rdns → { info, provider }
  eip6963Providers = signal<Map<string, { info: any; provider: any }>>(new Map());

  globalConfig$ = this.store.select(state => state.appState.config).pipe(
    map((res) => ({
      ...res,
      maintenance: environment.production ? res.maintenance : false
    }))
  );

  chains: [Chain, ...Chain[]] = environment.chainId === 1 ? [mainnet] : [sepolia];

  constructor(
    private store: Store<GlobalState>,
    private ngZone: NgZone
  ) {
    // batch.multicall: reads made at the same moment (a page's ENS names, the paused flag, an item's
    // bid...) go out as ONE eth_call through Multicall3 instead of one request each
    this.l1Client = createPublicClient({
      chain: this.chains[0],
      batch: { multicall: true },
      transport: fallback(uniqueUrls([
        environment.rpcHttpProvider,
        receiptRpcUrl,
        frontendBackupRpcUrl,
        ...PUBLIC_RPCS,
        relayRpcUrl,
      ]).map((u) => http(u)), { rank: false }),
    });

    this.l1PollingClient = createPublicClient({
      chain: this.chains[0],
      // Ankr FIRST here, deliberately, and it is worth writing down why because the
      // obvious reasoning points the other way.
      //
      // 6.8.26 briefly demoted Ankr to last, to protect the single remaining Ankr key.
      // That was wrong: the two providers are limited on different axes. Alchemy's Free
      // ceiling is THROUGHPUT — 500 CU/s — and we are already hitting it (764 CU/s peak,
      // 429s, 2026-10-21), while sitting at only 6.2M of 30M monthly CUs. Ankr's limit is
      // one account, not a rate.
      //
      // So steady, cheap, predictable traffic — this client's block polling — belongs on
      // Ankr, which keeps Alchemy's per-second headroom free for the bursty eth_call
      // reads that actually threaten the cap. Moving polling onto Alchemy added baseline
      // to the one meter with no room left.
      //
      // Since the keys moved behind /rpc (a Cloudflare function with a daily request quota),
      // this steady polling goes to the keyless public RPCs first and the proxy last.
      transport: fallback(uniqueUrls([
        ...PUBLIC_RPCS,
        frontendBackupRpcUrl,
        receiptRpcUrl,
        environment.rpcHttpProvider,
      ]).map((u) => http(u)), { rank: false, retryCount: 0 }),
    });

    // Dedicated client for receipt polling — uses the backup Alchemy key to
    // spread load and avoid hitting the primary key's rate limit.
    this.l1ReceiptClient = createPublicClient({
      chain: this.chains[0],
      transport: fallback(uniqueUrls([frontendBackupRpcUrl || receiptRpcUrl, ...PUBLIC_RPCS]).map((u) => http(u)), { rank: false }),
    });

    // Dedicated client for lottery + auction state reads.
    // Goes through the /rpc proxy (which spreads calls over both Alchemy keys),
    // then the keyless public RPCs and the indexer's /rpc relay.
    this.l1DedicatedClient = createPublicClient({
      chain: this.chains[0],
      batch: { multicall: true },
      transport: fallback(uniqueUrls([
        frontendBackupRpcUrl,
        environment.rpcHttpProvider,
        receiptRpcUrl,
        ...PUBLIC_RPCS,
        relayRpcUrl,
      ]).map((u) => http(u)), { rank: false, retryCount: 0 }),
    });

    this.l2Client = createPublicClient({
      chain: this.chains[1],
      transport: http(this.chains[1]?.rpcUrls.default.http[0] || environment.magmaRpcHttpProvider)
    });

    this.config = createConfig({
      chains: this.chains,
      transports: {
        [environment.chainId]: fallback(uniqueUrls([
          environment.rpcHttpProvider,
          receiptRpcUrl,
          frontendBackupRpcUrl,
          ...PUBLIC_RPCS,
          relayRpcUrl,
        ]).map((u) => http(u))),
        6969696969: http(environment.magmaRpcHttpProvider)
      },
      connectors: [
        injected({ shimDisconnect: true }),
        walletConnect({ projectId, metadata, showQrModal: true }),
      ],
      storage: createStorage({
        storage: typeof window !== 'undefined' ? window.localStorage : undefined,
        key: 'wagmi',
      }),
      ssr: false,
    });

    this.discoverEip6963Wallets();
    this.createListeners();
    // the block watcher starts only when something on screen asks for the block (wantBlocks)
    this.setupBlockWatcherVisibilityHandling();
    // no points watcher: a wallet's points are read from Supabase when it connects (every page
    // load), which is often enough, so connected wallets make no background RPC calls for them

    // setInterval(() => {
    //   console.log({
    //     l1: this.l1Client,
    //     l2: this.l2Client
    //   });
    // }, 10_000);
  }

  /**
   * Creates and initializes Web3 event listeners for account changes and blockchain events
   * @returns Promise that resolves when listeners are set up
   */
  createListeners(): void {
    // Read restore data BEFORE watchAccount — it fires immediately with
    // isDisconnected on page load, which would clear localStorage.
    const savedWallet = localStorage.getItem('ep_wallet');
    const savedType = localStorage.getItem('ep_wallet_type');

    // If no wallet is saved, clear stale WalletConnect sessions
    // to prevent the WC SDK from auto-popping the QR modal
    if (!savedWallet) {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('wc@2:')) localStorage.removeItem(key);
      }
    }

    this.connectedState = new Observable((observer) => watchAccount(this.config, {
      onChange: (account) => this.ngZone.run(() => observer.next(account))
    }));

    // wagmi reports every step (connecting, reconnecting, connected) for the same account, and each
    // setWalletAddress sets off the wallet's reads (points, funds, owned...): pass on real changes only
    let lastConnected: boolean | undefined, lastAddress: string | undefined | null = null;
    this.connectedState.pipe(
      tap((account: GetAccountReturnType) => {
        const addr = account.address?.toLowerCase();
        if (account.isConnected !== lastConnected) {
          lastConnected = account.isConnected;
          this.store.dispatch(appStateActions.setConnected({ connected: account.isConnected }));
        }
        if (addr !== lastAddress) {
          lastAddress = addr;
          this.store.dispatch(appStateActions.setWalletAddress({ walletAddress: addr }));
        }

        if (account.isConnected && account.address) {
          localStorage.setItem('ep_wallet', account.address.toLowerCase());
        }
        // ep_wallet is only cleared by disconnectWeb3() — NOT here.
        // Clearing here causes a race: reconnect() can temporarily set
        // status to 'disconnected' which wipes the saved wallet.
      }),
      catchError((err) => {
        console.error('[Web3Service] watchAccount error:', err);
        return of(err);
      }),
    ).subscribe();

    // Restore wallet from our saved snapshot
    this.connectionReady = this.restoreConnection(savedWallet, savedType);
  }

  private async restoreConnection(saved: string | null, savedType: string | null): Promise<void> {
    if (!saved) return;

    // Wait for wallet extensions to inject their providers
    await new Promise(r => setTimeout(r, 300));

    try {
      // reconnect() resolves serialized connectors from storage rehydration.
      // Without this, getWalletClient() fails with "getChainId is not a function".
      // Only reconnect the relevant connector to avoid WC SDK init delay (~5-10s).
      const targetConnectors = this.getReconnectConnectors(savedType);
      await reconnect(this.config, { connectors: targetConnectors });
      const account = getAccount(this.config);

      if (account.address && account.address.toLowerCase() === saved) {
        console.log('[Web3Service] Restored connection via reconnect');
        return;
      }

      // reconnect didn't restore the expected address — try manual connect
      if (savedType === 'walletConnect') {
        // WC session expired — clean up
        localStorage.removeItem('ep_wallet');
        localStorage.removeItem('ep_wallet_type');
        return;
      }

      // For injected wallets (Phantom, Rainbow, etc.), try targeted connect
      const phantom = (window as any).phantom?.ethereum;
      const connector = this.getConnectorForType(savedType, !!phantom);
      await wagmiConnect(this.config, { connector });

      const newAccount = getAccount(this.config);
      if (newAccount.address?.toLowerCase() !== saved) {
        try { await disconnect(this.config); } catch {}
        localStorage.removeItem('ep_wallet');
        localStorage.removeItem('ep_wallet_type');
      } else {
        console.log('[Web3Service] Restored connection with', savedType || 'injected');
      }
    } catch (err) {
      console.error('[Web3Service] restoreConnection failed:', err);
    }
  }

  /**
   * Returns the correct wagmi connector for a saved wallet type
   */
  private getConnectorForType(type: string | null, phantomHasAccount = false): any {
    if (type === 'walletConnect') {
      return this.config.connectors.find(c => c.id === 'walletConnect' || c.type === 'walletConnect');
    }
    // EIP-6963 first
    const rdnsMap: Record<string, string> = {
      'injected-metamask': 'io.metamask',
      'injected-phantom': 'app.phantom',
      'injected-rainbow': 'me.rainbow',
      'injected-magiceden': 'io.magiceden',
    };
    const rdns = type ? rdnsMap[type] : null;
    const eip6963 = rdns ? this.getEip6963Provider(rdns) : null;
    if (eip6963) {
      return injected({ target: () => ({ id: rdns!, name: type!, provider: eip6963 }) });
    }
    // Legacy fallback
    if (type === 'injected-metamask') {
      const provider = this.findProviderByFlag('isMetaMask', ['isPhantom', 'isRainbow']);
      if (provider) return injected({ target: () => ({ id: 'metamask', name: 'MetaMask', provider }) });
    }
    if (type === 'injected-phantom' || (!type && phantomHasAccount)) {
      const phantom = (window as any).phantom?.ethereum;
      if (phantom) return injected({ target: () => ({ id: 'phantom', name: 'Phantom', provider: phantom }) });
    }
    if (type === 'injected-rainbow') {
      const provider = this.findProviderByFlag('isRainbow');
      if (provider) return injected({ target: () => ({ id: 'rainbow', name: 'Rainbow', provider }) });
    }
    if (type === 'injected-magiceden') {
      const provider = (window as any).magicEden?.ethereum || this.findProviderByFlag('isMagicEden');
      if (provider) return injected({ target: () => ({ id: 'magiceden', name: 'Magic Eden', provider }) });
    }
    return injected();
  }

  /**
   * Returns only the relevant connectors for reconnect() to avoid
   * slow WC SDK initialization when the user uses an injected wallet.
   */
  private getReconnectConnectors(savedType: string | null): any[] {
    if (savedType === 'walletConnect') {
      return this.config.connectors.filter(c => c.type === 'walletConnect');
    }
    return this.config.connectors.filter(c => c.type === 'injected');
  }


  private discoverEip6963Wallets(): void {
    if (typeof window === 'undefined') return;
    const discovered = new Map<string, { info: any; provider: any }>();

    window.addEventListener('eip6963:announceProvider', ((event: any) => {
      const { info, provider } = event.detail || {};
      if (info?.rdns && provider) {
        discovered.set(info.rdns, { info, provider });
        this.eip6963Providers.set(new Map(discovered));
      }
    }) as EventListener);

    window.dispatchEvent(new Event('eip6963:requestProvider'));
  }

  getEip6963Provider(rdns: string): any {
    return this.eip6963Providers().get(rdns)?.provider || null;
  }

  hasEip6963Provider(rdns: string): boolean {
    return this.eip6963Providers().has(rdns);
  }

  private findProviderByFlag(flag: string, excludeFlags: string[] = []): any {
    const eth = (window as any).ethereum;
    if (!eth) return null;
    const match = (p: any) => p?.[flag] && excludeFlags.every(f => !p[f]);
    // EIP-5749 multi-provider array
    if (eth.providers?.length) {
      const p = eth.providers.find((p: any) => match(p));
      if (p) return p;
    }
    // providerMap (some wallets use Map instead of array)
    if (eth.providerMap?.size) {
      for (const p of eth.providerMap.values()) {
        if (match(p)) return p;
      }
    }
    // Single provider
    if (match(eth)) return eth;
    return null;
  }

  /**
   * Starts watching for new blocks on the L1 chain
   * Updates the current block number in the store when new blocks arrive
   */
  blockWatcher!: WatchBlockNumberReturnType | undefined;
  /** the block is read only while something on screen needs it (see wantBlocks): the menu's block
   *  line for quantumphunks.eth, an item's withdraw cooldown, a bidder's confirm countdown. Nothing
   *  else makes an eth_blockNumber call */
  private blockDemand = 0;
  /** asks for the current block until the returned release is called */
  wantBlocks(): () => void {
    this.blockDemand++;
    this.startBlockWatcher();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.blockDemand--;
      if (!this.blockDemand) this.stopBlockWatcher();
    };
  }
  startBlockWatcher(): void {
    if (this.blockWatcher || !this.blockDemand) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    this.blockWatcher = this.l1PollingClient.watchBlockNumber({
      emitOnBegin: true,
      poll: true,
      pollingInterval: 60_000,
      onBlockNumber: (blockNumber) => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const currentBlock = Number(blockNumber);
        this.store.dispatch(appStateActions.setCurrentBlock({ currentBlock }));
      },
      onError: (error) => {
        console.error('[Web3Service] Block watcher error, restarting:', error);
        this.blockWatcher = undefined;
        setTimeout(() => this.startBlockWatcher(), 10_000);
      }
    });
  }

  private stopBlockWatcher(): void {
    if (!this.blockWatcher) return;
    this.blockWatcher();
    this.blockWatcher = undefined;
  }

  private setupBlockWatcherVisibilityHandling(): void {
    if (typeof document === 'undefined') return;

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.stopBlockWatcher();
        return;
      }
      this.startBlockWatcher();
    });
  }

  /**
   * Opens the custom connect dialog
   */
  connect(): void {
    this.connectDialogOpen.set(true);
  }

  /**
   * Connects with a specific wallet connector chosen from the dialog
   */
  async connectWithConnector(connectorId: string): Promise<void> {
    try {
      let connector;

      const rdnsMap: Record<string, string> = {
        'injected-metamask': 'io.metamask',
        'injected-phantom': 'app.phantom',
        'injected-rainbow': 'me.rainbow',
        'injected-magiceden': 'io.magiceden',
      };

      if (connectorId === 'walletConnect') {
        connector = this.config.connectors.find(c => c.id === 'walletConnect' || c.type === 'walletConnect');
      } else {
        // Try EIP-6963 first (reliable, no window.ethereum hijacking)
        const rdns = rdnsMap[connectorId];
        const eip6963 = rdns ? this.getEip6963Provider(rdns) : null;
        if (eip6963) {
          connector = injected({ target: () => ({ id: rdns!, name: connectorId, provider: eip6963 }) });
        } else {
          // Fallback to legacy detection
          if (connectorId === 'injected-metamask') {
            const provider = this.findProviderByFlag('isMetaMask', ['isPhantom', 'isRainbow']);
            if (provider) connector = injected({ target: () => ({ id: 'metamask', name: 'MetaMask', provider }) });
          } else if (connectorId === 'injected-phantom') {
            const phantom = (window as any).phantom?.ethereum;
            if (phantom) connector = injected({ target: () => ({ id: 'phantom', name: 'Phantom', provider: phantom }) });
          } else if (connectorId === 'injected-rainbow') {
            const provider = this.findProviderByFlag('isRainbow');
            if (provider) connector = injected({ target: () => ({ id: 'rainbow', name: 'Rainbow', provider }) });
          } else if (connectorId === 'injected-magiceden') {
            const provider = (window as any).magicEden?.ethereum || this.findProviderByFlag('isMagicEden');
            if (provider) connector = injected({ target: () => ({ id: 'magiceden', name: 'Magic Eden', provider }) });
          }
        }
      }

      if (!connector) {
        console.warn('[Web3Service] Wallet not found:', connectorId);
        return;
      }

      await wagmiConnect(this.config, { connector });
      localStorage.setItem('ep_wallet_type', connectorId);
      this.connectDialogOpen.set(false);
      console.log('[Web3Service] Connected with', connectorId);
    } catch (error) {
      console.error('[Web3Service] Connection error:', error);
    }
  }

  /**
   * Disconnects the currently connected Web3 wallet
   * Clears wallet address and connection state from store
   */
  async disconnectWeb3(): Promise<void> {
    try { await disconnect(this.config); } catch {}
    localStorage.removeItem('ep_wallet');
    localStorage.removeItem('ep_wallet_type');
    this.store.dispatch(appStateActions.setWalletAddress({ walletAddress: undefined }));
    this.store.dispatch(appStateActions.setConnected({ connected: false }));
  }

  /**
   * Switches the connected wallet to the specified network
   * @param l Network to switch to - 'l1' for mainnet/testnet or 'l2' for Magma
   */
  async switchNetwork(l: 'l1' | 'l2' = 'l1'): Promise<void> {
    // Wait for connection restoration, but don't hang forever
    if (this.connectionReady) {
      await Promise.race([
        this.connectionReady,
        new Promise(resolve => setTimeout(resolve, 3000)),
      ]);
    }

    if (l === 'l1') {
      // wagmi's saved chain can lag the wallet's: a wallet switched to Sepolia after connecting
      // still reads as mainnet here, so nothing switched and the write then failed with "The
      // current chain of the connector (id: 11155111) does not match the connection's chain
      // (id: 1)". Ask the connector for the chain it is really on.
      let current: number | undefined;
      try { current = await getAccount(this.config).connector?.getChainId(); } catch {}
      if (current === undefined) {
        try { await reconnect(this.config); current = await getAccount(this.config).connector?.getChainId(); } catch {}
      }
      if (current === environment.chainId) return;
      try {
        await switchChain(this.config, { chainId: environment.chainId });
      } catch (err: any) {
        // Some wallets (MetaMask mobile among them) refuse switch requests outright with
        // "does not support programmatic chain switching". That must not stop the action: a
        // wallet that is already on the right chain (or whose chain couldn't be read) signs
        // fine, and one on the wrong chain gets the wallet's own chain error at signing.
        const msg = String(err?.shortMessage || err?.message || '');
        if (err?.name === 'SwitchChainNotSupportedError' || /programmatic chain switching/i.test(msg)) return;
        throw err;
      }
      return;
    }

    let chainId: number;
    let walletClient: GetWalletClientReturnType;
    try {
      chainId = getChainId(this.config);
      walletClient = await getWalletClient(this.config, { chainId });
    } catch {
      // Connector not fully hydrated — force reconnect and retry
      await reconnect(this.config);
      chainId = getChainId(this.config);
      walletClient = await getWalletClient(this.config, { chainId });
    }

    if (l === 'l2') {
      if (chainId === magma.id) return;
      return await walletClient?.switchChain({ id: magma.id });
    }
  }

  /**
   * Gets the active wallet client
   * @returns Promise resolving to the wallet client instance
   */
  async getActiveWalletClient(): Promise<GetWalletClientReturnType> {
    return await getWalletClient(this.config);
  }

  /**
   * Returns the correct market contract address for a given item.
   * If the owner is an old market address, returns that address.
   * If the slug is an OG collection slug, returns the first old market address.
   * Otherwise returns the new market address.
   */
  resolveMarketAddress(opts?: { owner?: string; slug?: string }): string {
    if (this.isOldMarketAddress(opts?.owner)) {
      return (opts?.owner || '').toLowerCase();
    }
    if (opts?.slug && ogSlugs.includes(opts.slug) && oldMarketAddresses.length > 0) {
      return oldMarketAddresses[0];
    }
    return marketAddress;
  }

  /**
   * Checks if an address has any pending withdrawals
   * @param address The address to check for withdrawals
   * @returns Promise resolving to the total pending withdrawal amount as a bigint
   */
  async checkHasWithdrawal(address: string): Promise<bigint> {
    // every market's balance in one fresh read (it runs on connect and after a transaction), which
    // Phleeca Bank then reuses; a failed read counts as 0 here
    this.forgetFunds();
    try { return (await this.fundsByMarket(address)).reduce((n, f) => n + f.wei, 0n); } catch { return 0n; }
  }

  /**
   * ETH waiting for `address` in every market contract, one entry per contract that holds any:
   * the EtherPhunks market, its old versions, and the QuantumPhunks (ERC-721C) market(s), which
   * keep sale proceeds and refunds the same pull-payment way.
   */
  private fundsOnce: { key: string; at: number; p: Promise<{ market: string; kind: 'etherphunks' | 'quantumphunks'; wei: bigint }[]> } | null = null;
  fundsByMarket(address: string): Promise<{ market: string; kind: 'etherphunks' | 'quantumphunks'; wei: bigint }[]> {
    // shared for a minute: connecting (checkHasWithdrawal) and Phleeca Bank both ask for it
    const key = address.toLowerCase();
    if (!this.fundsOnce || this.fundsOnce.key !== key || Date.now() - this.fundsOnce.at > 60_000) {
      const p = this.readFundsByMarket(key);
      this.fundsOnce = { key, at: Date.now(), p };
      p.catch(() => { if (this.fundsOnce?.p === p) this.fundsOnce = null; });
    }
    return this.fundsOnce.p;
  }

  /** forget the shared balances, so the next read is fresh (after a withdrawal or a sale) */
  forgetFunds() { this.fundsOnce = null; }

  private async readFundsByMarket(address: string): Promise<{ market: string; kind: 'etherphunks' | 'quantumphunks'; wei: bigint }[]> {
    const qpMarkets = [...new Set(Object.values(ERC721C_CONTRACT_SETS).map(c => c.marketplace.toLowerCase()))];
    const markets = [
      ...[marketAddress, ...oldMarketAddresses].map(m => ({ market: m, kind: 'etherphunks' as const, abi: EtherPhunksMarketABI as any })),
      ...qpMarkets.map(m => ({ market: m, kind: 'quantumphunks' as const, abi: QuantumPhunksMarketABI as any })),
    ];
    // every market's pendingWithdrawals in one multicall: one RPC request, not one per contract
    const res = await this.l1Client.multicall({
      contracts: markets.map(m => ({ address: m.market as `0x${string}`, abi: m.abi, functionName: 'pendingWithdrawals', args: [address as `0x${string}`] })),
    });
    return markets.map((m, i) => {
      // a failed read is not the same as owing nothing
      if (res[i].status !== 'success') throw new Error('Could not read the market balance');
      return { market: m.market, kind: m.kind, wei: res[i].result as bigint };
    }).filter(r => r.wei > 0n);
  }

  /** The wallet's own ETH balance. */
  async getEthBalance(address: string): Promise<bigint> {
    return this.l1Client.getBalance({ address: address as `0x${string}` });
  }

  /** Withdraw everything owed to the connected wallet from one market contract. */
  async withdrawFundsFrom(market: string, kind: 'etherphunks' | 'quantumphunks'): Promise<string | undefined> {
    this.forgetFunds();
    return this._writeMarketContractAt(market, 'withdraw', [], undefined, kind === 'quantumphunks' ? QuantumPhunksMarketABI as any : undefined);
  }

  /**
   * Checks if the marketplace contract is currently paused
   * @returns Promise resolving to true if paused, false otherwise
   */

  //////////////////////////////////////////////////////////////////////////////////////////////////////////////////////
  // L1 CONTRACT METHODS ///////////////////////////////////////////////////////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

  /**
   * Checks if a token is currently in escrow
   * @param tokenId The token ID to check
   * @returns Promise resolving to true if token is in escrow, false otherwise
   */
  async isInEscrow(tokenId: string, contractAddress: string = marketAddress): Promise<boolean> {
    const address = getAccount(this.config).address;
    if (!address) return false;

    const isInEscrow = await this._readMarketContractAt(contractAddress, 'userEthscriptionPossiblyStored', [address, tokenId]);
    return !!isInEscrow;
  }

  /**
   * Sends an ethscription to the marketplace contract
   * @param tokenId The token ID to send
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if token is already in escrow
   */
  async sendEthscriptionToContract(tokenId: string, contractAddress: string = marketAddress): Promise<string | undefined> {
    const escrowed = await this.isInEscrow(tokenId, contractAddress);
    if (escrowed) throw new Error('Phunk already in escrow');
    return await this.transferPhunk(tokenId, contractAddress as `0x${string}`);
  }

  /**
   * Withdraws a phunk from escrow
   * @param hashId The hash ID of the phunk to withdraw
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if phunk is not in escrow
   */
  async withdrawPhunk(hashId: string, contractAddress: string = marketAddress): Promise<string | undefined> {
    // Skip isInEscrow check for old market — its view function reverts for OG collection items
    if (!this.isOldMarketAddress(contractAddress)) {
      const escrowed = await this.isInEscrow(hashId, contractAddress);
      if (!escrowed) throw new Error('Phunk not in escrow');
    }
    return await this._writeMarketContractAt(contractAddress, 'withdrawPhunk', [hashId]);
  }

  /**
   * Withdraws multiple phunks from escrow in a single transaction
   * @param hashIds Array of hash IDs to withdraw
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if no phunks are selected
   */
  async withdrawBatch(hashIds: string[], contractAddress: string = marketAddress): Promise<string | undefined> {
    if (!hashIds.length) throw new Error('No phunks selected');
    return await this._writeMarketContractAt(contractAddress, 'withdrawBatchPhunks', [hashIds]);
  }

  /**
   * Decodes input data from a transaction
   * @param data The transaction input data to decode
   * @returns Promise resolving to the decoded function data
   */
  async decodeInputData(data: string): Promise<any> {
    const decoded = decodeFunctionData({
      abi: EtherPhunksMarketABI,
      data: data as `0x${string}`,
    });
    return decoded;
  }

  /**
   * Internal helper: executes a write operation on any marketplace contract
   */
  private async _writeMarketContractAt(
    contractAddress: string,
    functionName: string,
    args: any[],
    value?: string,
    abi?: readonly any[]
  ): Promise<string | undefined> {
    if (!functionName) return;
    await this.switchNetwork();

    const chainId = getChainId(this.config);
    const walletClient = await getWalletClient(this.config, { chainId });

    if (!walletClient) throw new Error('No wallet connected. Please reconnect your wallet.');

    const { maintenance } = await firstValueFrom(this.globalConfig$);
    if (maintenance && environment.production) throw new Error('In maintenance mode');

    const data = encodeFunctionData({
      abi: (abi || EtherPhunksMarketABI) as any,
      functionName,
      args,
    });

    const rawTx: any = {
      account: walletClient.account.address as `0x${string}`,
      to: contractAddress as `0x${string}`,
      data,
      value: value ? BigInt(value) : undefined,
    };

    return await this.sendTransactionWithFallback(walletClient, rawTx);
  }

  /**
   * Executes a write operation on the marketplace contract
   */
  async writeMarketContract(
    functionName: string,
    args: any[],
    value?: string,
    contractAddress: string = marketAddress
  ): Promise<string | undefined> {
    return this._writeMarketContractAt(contractAddress, functionName, args, value);
  }

  /**
   * Internal helper: reads data from any marketplace contract
   */
  // In-memory cache of (contract, function, args) → null when the call always reverts.
  // Avoids burning CU on the same failed read repeatedly within a session.
  private _readFailureCache = new Map<string, true>();

  // Functions ACTUALLY present on the old DystoLabz contract at 0xD341...
  // (verified by extracting function selectors from its deployed bytecode).
  // The V2 ABI in our codebase advertises additional bid/royalty functions that
  // don't exist on the deployed contract — calling those hits fallback() and
  // reverts with "Invalid ethscription length", burning CU on every retry.
  // Short-circuit those calls before they reach the RPC.
  private static readonly OLD_DYSTOLABZ_FUNCTIONS = new Set([
    'paused', 'owner', 'contractVersion', 'pointsAddress',
    'ETHSCRIPTION_TRANSFER_COOLDOWN_BLOCKS',
    'pendingWithdrawals', 'phunksOfferedForSale', 'phunkBids',
    'userEthscriptionPossiblyStored', 'userEthscriptionDefinitelyNotStored',
    'blocksRemainingUntilValidTransfer',
    // Writes (still validated by ABI; just allow-list them):
    'offerPhunkForSale', 'offerPhunkForSaleToAddress', 'batchOfferPhunkForSale',
    'phunkNoLongerForSale', 'batchBuyPhunk',
    'withdraw', 'withdrawPhunk', 'withdrawBatchPhunks',
    'pause', 'unpause', 'setPointsAddress', 'transferOwnership', 'renounceOwnership',
  ]);

  private async _readMarketContractAt(
    contractAddress: string,
    functionName: any,
    args: (string | undefined)[]
  ): Promise<any | null> {
    // Hard short-circuit: if calling old DystoLabz with a function it doesn't have,
    // return null without burning RPC. Saves CU on every page that probes royalty/bid
    // state on the old contract.
    if (this.isOldMarketAddress(contractAddress) &&
        !Web3Service.OLD_DYSTOLABZ_FUNCTIONS.has(functionName as string)) {
      return null;
    }
    const cacheKey = `${contractAddress.toLowerCase()}:${functionName}:${JSON.stringify(args)}`;
    if (this._readFailureCache.has(cacheKey)) return null;
    try {
      const call: any = await this.l1Client.readContract({
        address: contractAddress as `0x${string}`,
        abi: EtherPhunksMarketABI,
        functionName,
        args: args as any,
      });
      return call;
    } catch (error) {
      this._readFailureCache.set(cacheKey, true);
      return null;
    }
  }

  /**
   * Reads data from the marketplace contract
   */
  async readMarketContract(
    functionName: any,
    args: (string | undefined)[],
    contractAddress: string = marketAddress
  ): Promise<any | null> {
    return this._readMarketContractAt(contractAddress, functionName, args);
  }

  /**
   * Waits for a transaction to be mined and returns the receipt
   * @param hash The transaction hash to wait for
   * @returns Promise resolving to the transaction receipt
   * @throws Error if no public client
   */
  /** waits until `hash` is `n` blocks deep, so a wallet whose node runs a block behind sees it too */
  async waitForConfirmations(hash: string, n: number): Promise<TransactionReceipt> {
    const chainId = getChainId(this.config);
    const publicClient = getPublicClient(this.config, { chainId });
    if (!publicClient) throw new Error('No public client');
    return publicClient.waitForTransactionReceipt({ hash: hash as `0x${string}`, confirmations: n });
  }

  async waitForTransaction(hash: string): Promise<TransactionReceipt> {
    const chainId = getChainId(this.config);
    const publicClient = getPublicClient(this.config, { chainId });
    if (!publicClient) throw new Error('No public client');
    const transaction = await publicClient.waitForTransactionReceipt({ hash: hash as `0x${string}` });
    return transaction;
  }

  /**
   * Lists a phunk for sale
   * @param hashId The hash ID of the phunk to list
   * @param value The price in ETH
   * @param toAddress Optional specific address that can buy the phunk
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if toAddress is invalid
   */
  async offerPhunkForSale(
    hashId: string,
    value: number,
    toAddress?: string | null,
    contractAddress: string = marketAddress
  ): Promise<string | undefined> {
    const weiValue = value * 1e18;
    if (toAddress) {
      if (!isAddress(toAddress)) throw new Error('Invalid address');
      return this._writeMarketContractAt(
        contractAddress,
        'offerPhunkForSaleToAddress',
        [hashId, weiValue, toAddress]
      );
    }

    // Old market's offerPhunkForSale has a different signature (extra revSharePercentage param).
    // Use offerPhunkForSaleToAddress with zeroAddress which works on both contracts.
    if (this.isOldMarketAddress(contractAddress)) {
      return this._writeMarketContractAt(
        contractAddress,
        'offerPhunkForSaleToAddress',
        [hashId, weiValue, zeroAddress]
      );
    }

    return this._writeMarketContractAt(
      contractAddress,
      'offerPhunkForSale',
      [hashId, weiValue]
    );
  }

  /**
   * Escrows and lists a phunk for sale in one transaction
   * @param hashId The hash ID of the phunk
   * @param value The price in ETH
   * @param toAddress The address that can buy the phunk (defaults to zero address)
   * @returns Promise resolving to the transaction hash if successful
   */
  async escrowAndOfferPhunkForSale(
    hashId: string,
    value: number,
    toAddress: string = zeroAddress,
    contractAddress: string = marketAddress
  ): Promise<string | undefined> {
    const weiValue = this.ethToWei(value);

    // The OG market (0xd341…, V2_1) has NO deposit-and-list path (neither signature is in its
    // bytecode): the 4-word call was read as a bulk deposit of 4 "hashes", escrowing the item
    // without listing it. Deposit first, then list in a second tx.
    if (this.isOldMarketAddress(contractAddress)) {
      const depositHash = await this.batchTransferPhunks([hashId], contractAddress);
      if (!depositHash) return undefined;
      await this.pollReceipt(depositHash);
      return await this.offerPhunkForSale(hashId, value, toAddress, contractAddress);
    }

    // Our market compares against keccak256("DEPOSIT_AND_LIST_SIGNATURE") (verified in the
    // deployed bytecode). The raw-ASCII word used before made the call a bulk deposit, so the
    // item was escrowed but never listed.
    const sig = keccak256(toHex(stringToBytes('DEPOSIT_AND_LIST_SIGNATURE')));
    const bytes32Value = weiValue.toString(16).padStart(64, '0');
    toAddress = toAddress.toLowerCase().replace('0x', '').padStart(64, '0');

    return await this.batchTransferPhunks([hashId, sig, bytes32Value, toAddress], contractAddress);
  }

  /**
   * Lists multiple phunks for sale in one transaction
   * @param hashIds Array of hash IDs to list
   * @param listPrices Array of prices in ETH corresponding to each hash ID
   * @returns Promise resolving to the transaction hash if successful
   */
  async batchOfferPhunkForSale(hashIds: string[], listPrices: number[], contractAddress: string = marketAddress): Promise<string | undefined> {
    const weiValues = listPrices.map((price) => this.ethToWei(price));

    // Same 2-argument call on every market, the OG one (0xd341…) included. Its bytecode has
    // batchOfferPhunkForSale(bytes32[],uint256[]) (0x0663d765) and NO 3-argument revShare
    // variant (0x7234988a): that call fell through to the deposit fallback and reverted with
    // "Invalid ethscription length", so bulk listing on the OG market never worked.
    return this._writeMarketContractAt(contractAddress, 'batchOfferPhunkForSale', [hashIds, weiValues]);
  }

  /**
   * Buys multiple phunks in one transaction
   * @param phunks Array of Phunk objects to buy
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if user is banned or no phunks are selected
   */
  // ─── V3_2 Bid functions ─────────────────────────────────────────

  /** Step 1: bidder locks ETH against (currentOwner, hashId). */
  async enterBid(hashId: string, currentOwner: string, valueEth: number): Promise<string | undefined> {
    const weiValue = this.ethToWei(valueEth).toString();
    return this._writeMarketContractAt(marketAddress, 'enterBid', [hashId, currentOwner], weiValue, EtherPhunksMarketV3ABI as any);
  }

  /** Bidder cancels their bid (only if not yet accepted). */
  async withdrawBid(hashId: string, currentOwner: string): Promise<string | undefined> {
    return this._writeMarketContractAt(marketAddress, 'withdrawBid', [hashId, currentOwner], undefined, EtherPhunksMarketV3ABI as any);
  }

  /** Step 2: owner accepts bid (ethscription must be escrowed already). */
  async acceptBid(hashId: string, bidder: string, minValueWei: string): Promise<string | undefined> {
    return this._writeMarketContractAt(marketAddress, 'acceptBid', [hashId, bidder, minValueWei], undefined, EtherPhunksMarketV3ABI as any);
  }

  /**
   * Step 2 (combined, V3_3): escrow the ethscription AND accept the bid in ONE tx.
   * Builds the DEPOSIT_AND_ACCEPT_BID fallback calldata and sends the ethscription
   * to the market contract. Layout: [phunkId][sig][bidder][minValue], each 32 bytes.
   * Use this when the phunk is NOT already in escrow.
   */
  async escrowAndAcceptBid(hashId: string, bidder: string, minValueWei: string): Promise<string | undefined> {
    const sig = keccak256(toHex(stringToBytes('DEPOSIT_AND_ACCEPT_BID_SIGNATURE')));
    const bidderWord = bidder.toLowerCase().replace('0x', '').padStart(64, '0');
    const minValueWord = BigInt(minValueWei).toString(16).padStart(64, '0');
    return await this.batchTransferPhunks([hashId, sig, bidderWord, minValueWord], marketAddress);
  }

  /** Step 3: bidder confirms after 5-block cooldown — atomic swap. */
  async confirmBid(hashId: string, currentOwner: string): Promise<string | undefined> {
    return this._writeMarketContractAt(marketAddress, 'confirmBid', [hashId, currentOwner], undefined, EtherPhunksMarketV3ABI as any);
  }

  /** Read the current bid for (owner, hashId). Returns Bid struct or null if no bid. */
  async getBid(owner: string, hashId: string): Promise<{
    hasBid: boolean;
    bidder: string;
    value: bigint;
    acceptedBlock: bigint;
  } | null> {
    try {
      const result: any = await this.l1Client.readContract({
        address: marketAddress as `0x${string}`,
        abi: EtherPhunksMarketV3ABI as any,
        functionName: 'bids',
        args: [owner, hashId],
      });
      if (!result || !result[0]) return null;
      return { hasBid: result[0], bidder: result[1], value: result[2], acceptedBlock: result[3] };
    } catch {
      return null;
    }
  }

  // ─── QuantumPhunks market (ERC-721C collections, e.g. cryptophunksv67) ────────
  // Approval-based (no escrow). Keyed by (collection contract, tokenId).

  /** Read the current bid for (collection, tokenId) on the QP market. */
  async qpGetBid(market: string, collection: string, tokenId: number | string): Promise<{ hasBid: boolean; bidder: string; value: bigint } | null> {
    try {
      const r: any = await this.l1Client.readContract({ address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'bids', args: [collection as `0x${string}`, BigInt(tokenId)] });
      if (!r || !r[0]) return null;
      return { hasBid: r[0], bidder: r[1], value: r[2] };
    } catch { return null; }
  }

  /** Read the current sale offer for (collection, tokenId). */
  async qpGetOffer(market: string, collection: string, tokenId: number | string): Promise<{ isForSale: boolean; seller: string; minValue: bigint; onlySellTo: string } | null> {
    try {
      const r: any = await this.l1Client.readContract({ address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'offers', args: [collection as `0x${string}`, BigInt(tokenId)] });
      if (!r || !r[0]) return null;
      return { isForSale: r[0], seller: r[1], minValue: r[2], onlySellTo: r[3] };
    } catch { return null; }
  }

  /**
   * QP market V4: is the listing on (collection, tokenId) still buyable? A listing dies once its
   * token moves (it is bound to the token's ownership epoch) or the seller cancels everything,
   * even though the `offers` row stays until someone clears it. `null` = could not read.
   */
  async qpIsOfferLive(market: string, collection: string, tokenId: number | string): Promise<boolean | null> {
    try {
      return await this.l1Client.readContract({ address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'isOfferLive', args: [collection as `0x${string}`, BigInt(tokenId)] }) as boolean;
    } catch { return null; }
  }

  /** Offer + liveness for many (collection, tokenId) pairs in ONE multicall (one RPC request),
   *  for cart checkout. A pair whose read failed comes back as null. */
  async qpOffersLive(market: string, pairs: { nft: string; tokenId: number }[]): Promise<({ isForSale: boolean; minValue: bigint; live: boolean } | null)[]> {
    if (!pairs.length) return [];
    const res = await this.l1Client.multicall({
      contracts: pairs.flatMap((x) => [
        { address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'offers', args: [x.nft as `0x${string}`, BigInt(x.tokenId)] },
        { address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'isOfferLive', args: [x.nft as `0x${string}`, BigInt(x.tokenId)] },
      ]),
    });
    return pairs.map((_, i) => {
      const o = res[i * 2], l = res[i * 2 + 1];
      if (o.status !== 'success' || l.status !== 'success') return null;
      const r = o.result as any;
      return { isForSale: !!r[0], minValue: BigInt(r[2]), live: l.result as boolean };
    });
  }

  /** `qpIsOfferLive` for many tokens in one multicall. Tokens whose read failed are left out. */
  async qpDeadOffers(market: string, collection: string, tokenIds: number[]): Promise<Set<number>> {
    const dead = new Set<number>();
    if (!tokenIds.length) return dead;
    try {
      const res = await this.l1Client.multicall({
        contracts: tokenIds.map((t) => ({ address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'isOfferLive', args: [collection as `0x${string}`, BigInt(t)] })),
      });
      res.forEach((r, i) => { if (r.status === 'success' && r.result === false) dead.add(tokenIds[i]); });
    } catch { /* unknown: show nothing as dead rather than guess */ }
    return dead;
  }

  /**
   * Is the QP market approved to move this collection's NFTs for `owner`?
   * Returns true/false when the read succeeds, or `null` when it could NOT be
   * determined (all RPCs errored). Callers must never treat `null` as "not
   * approved" — doing so previously caused an endless re-approval loop when the
   * isApprovedForAll read hit a transient RPC/CORS error. Tries several clients
   * before giving up so one flaky endpoint doesn't mask a valid approval.
   */
  async qpIsApproved(collection: string, owner: string, market: string): Promise<boolean | null> {
    const clients = [this.l1Client, this.l1DedicatedClient, this.l1PollingClient].filter(Boolean) as PublicClient[];
    for (const client of clients) {
      try {
        return await client.readContract({ address: collection as `0x${string}`, abi: ERC721_APPROVAL_ABI as any, functionName: 'isApprovedForAll', args: [owner as `0x${string}`, market as `0x${string}`] }) as boolean;
      } catch {
        // fall through to the next client
      }
    }
    return null; // could not determine — do NOT assume "not approved"
  }

  /** One-time approval so the QP market can transfer the seller's NFT on buy/accept-bid. */
  async qpSetApproval(collection: string, market: string): Promise<string | undefined> {
    return this._writeMarketContractAt(collection, 'setApprovalForAll', [market, true], undefined, ERC721_APPROVAL_ABI as any);
  }

  /**
   * Direct wallet-to-wallet transfer of an ERC-721C NFT (e.g. cryptophunksv67) via
   * transferFrom on the NFT contract itself. The token owner is exempt from the
   * collection's operator whitelist, so this succeeds even while third-party
   * marketplace approvals stay blocked (keeping trading on the QP market).
   * @param collection The ERC-721C NFT contract address
   * @param tokenId The token ID to transfer (positive)
   * @param toAddress The recipient address
   */
  async transferNft(collection: string, tokenId: number | string, toAddress: string): Promise<string | undefined> {
    if (!collection) throw new Error('No collection');
    if (!toAddress) throw new Error('No address provided');
    if (this.isAuctionHouse(toAddress)) {
      throw new Error('That is the Auction House. A plain transfer would not auction it: use "Add to auction" instead.');
    }
    const from = getAccount(this.config).address;
    if (!from) throw new Error('No wallet connected');
    return this._writeMarketContractAt(
      collection,
      'transferFrom',
      [from as `0x${string}`, toAddress as `0x${string}`, BigInt(tokenId)],
      undefined,
      ERC721_TRANSFER_ABI as any,
    );
  }

  /**
   * Ensure the connected wallet has approved the QP market for this collection.
   * Listing itself does NOT need approval (offerPhunkForSale only checks ownerOf),
   * so we send an approval tx only when we can POSITIVELY confirm it's missing.
   * If the check can't be read (returns null), we skip it rather than re-firing
   * approval forever — the listing still works and the (likely already-present)
   * approval isn't disturbed.
   */
  isAuctionHouse(address?: string | null): boolean {
    return !!address && address.toLowerCase() === AUCTION_HOUSE_721.toLowerCase();
  }

  /**
   * Put pieces into the ERC-721 auction house the right way (they are pulled in by the house, so it knows to
   * auction them): v67 pieces join the random pool (deposit), any other collection joins the back of the
   * featured queue (queue), in the order given, at the default length. Guardian wallet only. Sends the
   * collection approval and the auction-house approval first if either is missing. Returns the last tx hash.
   */
  async addToAuctionHouse(collection: string, tokenIds: Array<number | string>): Promise<string | undefined> {
    const me = getAccount(this.config).address;
    if (!me) throw new Error('No wallet connected');
    if (!tokenIds.length) throw new Error('Nothing selected');
    const house = AUCTION_HOUSE_721 as `0x${string}`;
    const guardian = await this.l1Client.readContract({ address: house, abi: AUCTION_HOUSE_ADD_ABI, functionName: 'guardian' }) as string;
    if (guardian.toLowerCase() !== me.toLowerCase()) throw new Error('Only the Auction House guardian wallet can add pieces to the auction.');
    const ids = tokenIds.map(id => BigInt(id));
    const isV67 = collection.toLowerCase() === AUCTION_HOUSE_V67_NFT.toLowerCase();

    if (!isV67) {
      const allowed = await this.l1Client.readContract({ address: house, abi: AUCTION_HOUSE_ADD_ABI, functionName: 'collectionAllowed', args: [collection as `0x${string}`] });
      if (!allowed) {
        const h = await this._writeMarketContractAt(house, 'setCollectionAllowed', [collection, true], undefined, AUCTION_HOUSE_ADD_ABI as any);
        if (h) await this.pollReceipt(h);
      }
    }
    await this.qpEnsureApproval(collection, house); // the house pulls each piece with transferFrom
    return isV67
      ? this._writeMarketContractAt(house, 'deposit', [ids], undefined, AUCTION_HOUSE_ADD_ABI as any)
      : this._writeMarketContractAt(house, 'queue', [collection, ids, []], undefined, AUCTION_HOUSE_ADD_ABI as any);
  }

  async qpEnsureApproval(collection: string, market: string): Promise<void> {
    const address = getAccount(this.config).address;
    if (!address) throw new Error('No wallet connected');
    const approved = await this.qpIsApproved(collection, address, market);
    if (approved !== false) return; // already approved, or couldn't confirm → don't spam approvals
    const hash = await this.qpSetApproval(collection, market);
    if (hash) await this.pollReceipt(hash);
  }

  async qpEnterBid(market: string, collection: string, tokenId: number | string, valueEth: number): Promise<string | undefined> {
    return this._writeMarketContractAt(market, 'enterBidForPhunk', [collection, BigInt(tokenId)], this.ethToWei(valueEth).toString(), QuantumPhunksMarketABI as any);
  }
  async qpWithdrawBid(market: string, collection: string, tokenId: number | string): Promise<string | undefined> {
    return this._writeMarketContractAt(market, 'withdrawBidForPhunk', [collection, BigInt(tokenId)], undefined, QuantumPhunksMarketABI as any);
  }
  async qpAcceptBid(market: string, collection: string, tokenId: number | string, minPriceWei: string): Promise<string | undefined> {
    return this._writeMarketContractAt(market, 'acceptBidForPhunk', [collection, BigInt(tokenId), BigInt(minPriceWei)], undefined, QuantumPhunksMarketABI as any);
  }
  async qpOfferForSale(market: string, collection: string, tokenId: number | string, valueEth: number): Promise<string | undefined> {
    return this._writeMarketContractAt(market, 'offerPhunkForSale', [collection, BigInt(tokenId), parseEther(valueEth.toString())], undefined, QuantumPhunksMarketABI as any);
  }
  /** Bulk list in one tx (V5 `batchOfferPhunkForSale`, max 100). Reverts as a whole if any item isn't the caller's. */
  async qpBatchOffer(market: string, collections: string[], tokenIds: (number | string)[], pricesEth: (number | string)[]): Promise<string | undefined> {
    return this._writeMarketContractAt(
      market,
      'batchOfferPhunkForSale',
      [collections.map((c) => c as `0x${string}`), tokenIds.map((id) => BigInt(id)), pricesEth.map((p) => parseEther(String(p)))],
      undefined,
      QuantumPhunksMarketABI as any,
    );
  }
  /** True once the proxy runs V5 (bulk list). */
  async qpSupportsBatchOffer(market: string): Promise<boolean> {
    try {
      return await this.l1DedicatedClient.readContract({ address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'supportsBatchOffer' }) as boolean;
    } catch { return false; }
  }
  async qpNoLongerForSale(market: string, collection: string, tokenId: number | string): Promise<string | undefined> {
    return this._writeMarketContractAt(market, 'phunkNoLongerForSale', [collection, BigInt(tokenId)], undefined, QuantumPhunksMarketABI as any);
  }
  async qpBuy(market: string, collection: string, tokenId: number | string, valueWei: string): Promise<string | undefined> {
    return this._writeMarketContractAt(market, 'buyPhunk', [collection, BigInt(tokenId)], valueWei, QuantumPhunksMarketABI as any);
  }
  /**
   * Sweep: buy as many of the listed items as are still available, in one tx (best-effort).
   * `maxPricesWei[i]` is the most the buyer will pay for `tokenIds[i]`; items that got sniped,
   * delisted, or whose price rose above the max are skipped and the unspent `valueWei` is refunded
   * on-chain to the buyer's pull balance. `valueWei` is the budget (sum of maxPrices).
   */
  async qpBatchBuy(market: string, collections: string[], tokenIds: (number | string)[], maxPricesWei: string[], valueWei: string): Promise<string | undefined> {
    return this._writeMarketContractAt(
      market,
      'buyPhunkBatch',
      [collections.map((c) => c as `0x${string}`), tokenIds.map((id) => BigInt(id)), maxPricesWei.map((p) => BigInt(p))],
      valueWei,
      QuantumPhunksMarketABI as any,
    );
  }
  /** True only on the upgraded impl that has buyPhunkBatch — lets the UI gate the sweep until the proxy is upgraded. */
  async qpSupportsBatchBuy(market: string): Promise<boolean> {
    try {
      return await this.l1DedicatedClient.readContract({ address: market as `0x${string}`, abi: QuantumPhunksMarketABI as any, functionName: 'supportsBatchBuy' }) as boolean;
    } catch { return false; }
  }

  async batchBuyPhunks(
    phunks: Phunk[],
    contractAddress: string = marketAddress
  ): Promise<string | undefined> {
    const address = getAccount(this.config).address;

    const escrowAndListing = await this.fetchMultipleEscrowAndListing(phunks, contractAddress);

    const hashIds = [];
    const minSalePricesInWei = [];
    const sellers: string[] = [];
    let priceChanged = false;

    let total = BigInt(0);

    if (environment.chainId === 11155111) {
      const isBanned = await firstValueFrom(this.store.select(selectIsBanned));
      if (isBanned) throw new Error('User is banned from buying');
    }

    for (const [i, phunk] of phunks.entries()) {
      const hashId = phunk.hashId;
      const entry = escrowAndListing[hashId];

      if (!entry) continue;

      const stored = entry.stored;
      const listed = entry[0];
      const listedBy = entry[2];
      const onchainPrice = entry[3] !== undefined ? BigInt(entry[3]) : null;

      if (
        !phunk.listing ||
        !listed ||
        !stored ||
        listedBy.toLowerCase() !== phunk.prevOwner?.toLowerCase() ||
        phunk.prevOwner?.toLowerCase() === address?.toLowerCase()
      ) continue;

      // The price shown came from our DB; only buy if the contract agrees (seller may have
      // changed it). Never send a price the buyer didn't see.
      if (onchainPrice !== null && onchainPrice !== BigInt(phunk.listing.minValue)) {
        priceChanged = true;
        continue;
      }

      hashIds.push(phunk.hashId);
      minSalePricesInWei.push(BigInt(phunk.listing.minValue));
      sellers.push(listedBy);
      total += BigInt(phunk.listing.minValue);
    }

    if (!hashIds.length || !minSalePricesInWei.length) {
      throw new Error(priceChanged ? 'Listing price changed, please refresh' : 'No phunks selected');
    }
    // ~40k gas per item; 300 keeps a sweep well under the 16.7M per-tx gas cap.
    if (hashIds.length > 300) throw new Error('Too many items in one sweep (max 300)');

    // OG market (contractVersion 4, MarketV2_2): the old batchBuyPhunk now reverts with
    // LegacyPurchasesDisabled(); purchases go through batchBuyPhunksFromOwners, which names
    // each seller (the listedBy we just verified above).
    if (this.isOldMarketAddress(contractAddress)) {
      return this._writeMarketContractAt(
        contractAddress,
        'batchBuyPhunksFromOwners',
        [sellers, hashIds, minSalePricesInWei],
        total as any,
        OG_MARKET_BUY_ABI as any
      );
    }

    // V3_6+: name the seller we just verified, so a listing swapped in front of this tx
    // (fake-deposit front-run) reverts instead of paying the wrong address.
    if (await this.marketSupportsBatchBuyFrom(contractAddress)) {
      return this._writeMarketContractAt(
        contractAddress,
        'batchBuyPhunkFrom',
        [hashIds, minSalePricesInWei, sellers],
        total as any,
        EtherPhunksMarketV3ABI as any
      );
    }

    return this._writeMarketContractAt(
      contractAddress,
      'batchBuyPhunk',
      [hashIds, minSalePricesInWei],
      total as any
    );
  }

  /** True once the ethscriptions market runs V3_6 (per-seller offers, seller-named buys).
   *  Legacy markets → false. A true answer is cached (it never goes back); false is re-checked
   *  after a minute so the site switches over soon after the proxy upgrade. */
  private batchBuyFromCache = new Map<string, { v: boolean; at: number }>();
  private async marketSupportsBatchBuyFrom(market: string): Promise<boolean> {
    if (this.isOldMarketAddress(market)) return false;   // OG market never upgrades to V3_6
    const key = market.toLowerCase();
    const hit = this.batchBuyFromCache.get(key);
    if (hit && (hit.v || Date.now() - hit.at < 60_000)) return hit.v;
    let v = false;
    try {
      v = await this.l1DedicatedClient.readContract({ address: market as `0x${string}`, abi: EtherPhunksMarketV3ABI as any, functionName: 'supportsBatchBuyFrom' }) as boolean;
    } catch { v = false; }
    this.batchBuyFromCache.set(key, { v, at: Date.now() });
    return v;
  }

  /** Read call for the listing a given depositor has open. V3_6: that seller's own offer
   *  (getOffer); before: the single per-hash slot. Both return the same tuple order. */
  private async listingCall(market: string, seller: string, hashId: string, perSeller?: boolean): Promise<any> {
    const useGetOffer = perSeller ?? await this.marketSupportsBatchBuyFrom(market);
    return useGetOffer
      ? { address: market as `0x${string}`, abi: EtherPhunksMarketV3ABI as any, functionName: 'getOffer', args: [seller as `0x${string}`, hashId as `0x${string}`] }
      : { address: market as `0x${string}`, abi: EtherPhunksMarketABI as any, functionName: 'phunksOfferedForSale', args: [hashId as `0x${string}`] };
  }

  /**
   * Cancels a phunk listing
   * @param hashId The hash ID of the phunk to delist
   * @returns Promise resolving to the transaction hash if successful
   */
  async phunkNoLongerForSale(hashId: string, contractAddress: string = marketAddress): Promise<string | undefined> {
    return this._writeMarketContractAt(contractAddress, 'phunkNoLongerForSale', [hashId]);
  }

  /**
   * Transfers a phunk to another address
   * @param hashId The hash ID of the phunk to transfer
   * @param toAddress The recipient address
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if no phunk selected or no address provided
   */
  async transferPhunk(hashId: string, toAddress: string, value: bigint = 0n): Promise<string | undefined> {
    if (!hashId) throw new Error('No phunk selected');
    if (!toAddress) throw new Error('No address provided');

    await this.switchNetwork();

    const chainId = getChainId(this.config);
    const wallet = await getWalletClient(this.config, { chainId });

    const tx = {
      chain: wallet.chain,
      account: getAccount(this.config).address as `0x${string}`,
      to: toAddress as `0x${string}`,
      value,
      data: hashId as `0x${string}`,
    };
    return await this.sendTransactionWithFallback(wallet, tx);
  }

  /**
   * Transfers multiple phunks in one transaction
   * @param hashIds Array of hash IDs to transfer
   * @param toAddress The recipient address
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if no phunks selected or no address provided
   */
  async batchTransferPhunks(hashIds: string[], toAddress: string | null): Promise<string | undefined> {
    if (!hashIds.length) throw new Error('No phunks selected');
    if (!toAddress) throw new Error('No address provided');
    const hash = hashIds.map((res) => res.replace('0x', '')).join('');
    return await this.transferPhunk(`0x${hash}`, toAddress);
  }

  /**
   * Locks a phunk in the bridge contract
   * @param hexArr Array of hex values for the lock transaction
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if no phunk selected
   */
  async lockPhunk(hexArr: string[]): Promise<string | undefined> {
    if (!hexArr.length) throw new Error('No phunk selected');
    await this.switchNetwork();

    const data = hexArr.map((res) => res.replace('0x', '')).join('');

    const chainId = getChainId(this.config);
    const wallet = await getWalletClient(this.config, { chainId });

    const req = await wallet.prepareTransactionRequest({
      chain: wallet.chain,
      account: getAccount(this.config).address as `0x${string}`,
      to: environment.bridgeAddress as `0x${string}`,
      value: BigInt(1000000000000000),
      data: `0x${data}` as `0x${string}`,
    });

    // console.log({req});

    return await this.sendTransactionWithFallback(wallet, req as any);
  }

  private async sendTransactionWithFallback(wallet: any, tx: any): Promise<string | undefined> {
    const account = (tx.account || wallet?.account?.address) as `0x${string}`;
    const params: any = { from: account, to: tx.to as `0x${string}` };
    if (tx.data) params.data = tx.data as `0x${string}`;
    if (tx.value !== undefined) params.value = toHex(BigInt(tx.value));
    if (tx.gas !== undefined) params.gas = toHex(BigInt(tx.gas));
    if (tx.maxFeePerGas !== undefined) params.maxFeePerGas = toHex(BigInt(tx.maxFeePerGas));
    if (tx.maxPriorityFeePerGas !== undefined) params.maxPriorityFeePerGas = toHex(BigInt(tx.maxPriorityFeePerGas));
    if (tx.nonce !== undefined) params.nonce = toHex(BigInt(tx.nonce));

    // Use eth_sendTransaction directly — avoids the wallet_sendTransaction path that some
    // wallet transports (e.g. WalletConnect with an expired session) route through an
    // Alchemy HTTP endpoint, which doesn't support signing.
    try {
      return await wallet.request({ method: 'eth_sendTransaction', params: [params] });
    } catch (err: any) {
      // Surface all errors directly — no retries, no window.ethereum fallback
      // (retries cause multiple wallet popups; injected fallback is redundant since
      // wagmi already routes injected wallets through window.ethereum).
      throw err;
    }
  }

  /**
   * Withdraws accumulated ETH from sales
   * @returns Promise resolving to the remaining withdrawal balance
   */
  async withdraw(): Promise<any> {
    const address = this.getCurrentAddress();
    if (!address) throw new Error('No wallet connected');

    // Withdraw from new market
    const newPending = (await this._readMarketContractAt(marketAddress, 'pendingWithdrawals', [address])) || BigInt(0);
    if (newPending > BigInt(0)) {
      const hash = await this._writeMarketContractAt(marketAddress, 'withdraw', []);
      await this.waitForTransaction(hash!);
    }

    // Withdraw from old market(s)
    for (const oldAddr of oldMarketAddresses) {
      const pending = (await this._readMarketContractAt(oldAddr, 'pendingWithdrawals', [address])) || BigInt(0);
      if (pending > BigInt(0)) {
        const hash = await this._writeMarketContractAt(oldAddr, 'withdraw', []);
        await this.waitForTransaction(hash!);
      }
    }

    // and the QuantumPhunks market(s)
    const qpFunds = await this.fundsByMarket(address).catch(() => []);
    for (const f of qpFunds.filter(f => f.kind === 'quantumphunks')) {
      const hash = await this.withdrawFundsFrom(f.market, f.kind);
      await this.waitForTransaction(hash!);
    }

    return await this.checkHasWithdrawal(address);
  }

  /**
   * Gets the points balance for a user
   * @param address The address to check points for
   * @returns Promise resolving to the points balance as a number
   */
  async getUserPoints(address: string): Promise<number> {
    const points = await this.l1Client.readContract({
      address: pointsAddress as `0x${string}`,
      abi: PointsABI,
      functionName: 'points',
      args: [address as `0x${string}`],
    });
    return Number(points);
  }

  /**
   * Gets the current points multiplier
   * @returns Promise resolving to the current multiplier value
   */
  async getMultiplier(): Promise<any> {
    // read on every page load but it changes rarely: kept in the browser for a day, and not
    // read at all for crawlers
    if (IS_BOT) return 1;
    try {
      const c = JSON.parse(localStorage.getItem('points-multiplier') || 'null');
      if (c && Date.now() - c.at < 24 * 3600_000) return c.v;   // changed by hand, rarely: a day
    } catch {}
    const multiplier = await this.l1Client.readContract({
      address: pointsAddress as `0x${string}`,
      abi: PointsABI,
      functionName: 'multiplier',
      args: [],
    });
    try { localStorage.setItem('points-multiplier', JSON.stringify({ at: Date.now(), v: Number(multiplier) })); } catch {}
    return multiplier;
  }

  /**
   * Fetches on-chain escrow and listing information for a given previous owner and hash ID.
   * @param prevOwner The previous owner's address.
   * @param hashId The hash ID of the item.
   * @returns Promise resolving to the escrow and listing information.
   */
  async fetchEscrowAndListing(prevOwner: string, hashId: string, contractAddress: string = marketAddress): Promise<any> {
    const contract = {
      address: contractAddress as `0x${string}`,
      abi: EtherPhunksMarketABI as any
    };

    if (this.isOldMarketAddress(contractAddress)) {
      const listing = await this.l1Client.readContract({
        ...contract,
        functionName: 'phunksOfferedForSale',
        args: [hashId as `0x${string}`],
      });
      return {
        stored: !!(listing as any)?.[0],
        ...(listing as any),
      };
    }

    const multicall = await this.l1Client.multicall({
      contracts: [{
        ...contract,
        functionName: 'userEthscriptionPossiblyStored',
        args: [prevOwner as `0x${string}`, hashId as `0x${string}`],
      },
      await this.listingCall(contractAddress, prevOwner, hashId)]
    });
    return multicall;
  }

  /**
   * Fetches multiple on-chain escrow and listing information for an array of Phunks.
   * @param phunks - An array of Phunks for which to fetch the information.
   * @returns Promise resolving to an object containing the combined escrow and listing information.
   */
  async fetchMultipleEscrowAndListing(phunks: Phunk[], contractAddress: string = marketAddress): Promise<any> {
    const contract = {
      address: contractAddress as `0x${string}`,
      abi: EtherPhunksMarketABI
    };

    if (this.isOldMarketAddress(contractAddress)) {
      const calls = phunks.map((phunk) => ({
        ...contract,
        functionName: 'phunksOfferedForSale',
        args: [phunk.hashId as `0x${string}`],
      }));

      const res = await this.l1Client.multicall({ contracts: calls });
      const combined: any = {};

      for (let i = 0; i < res.length; i++) {
        const result = (res[i] as any).result;
        const hashId = result?.[1];
        if (!hashId) continue;
        combined[hashId] = {
          stored: !!result?.[0],
          ...result,
        };
      }

      return combined;
    }

    const calls: any[] = [];
    const perSeller = await this.marketSupportsBatchBuyFrom(contractAddress);
    phunks = phunks.filter((p) => !!p.prevOwner);   // no depositor -> nothing to buy, and getOffer would throw
    for (const phunk of phunks) {
      calls.push({
        ...contract,
        functionName: 'userEthscriptionPossiblyStored',
        args: [phunk.prevOwner as `0x${string}`, phunk.hashId as `0x${string}`],
      });
      calls.push(await this.listingCall(contractAddress, phunk.prevOwner || '', phunk.hashId, perSeller));
    }

    const res = await this.l1Client.multicall({ contracts: calls });

    // console.log({res})

    const combined: any = {};
    for (let i = 0; i < res.length; i += 2) {
      const hashId = (res[i + 1] as any).result[1];
      if (!hashId) continue;
      combined[hashId] = {
        stored: (res[i] as any).result,
        ...(res[i + 1] as any).result,
      };
    }
    return combined;
  }

  //////////////////////////////////////////////////////////////////////////////////////////////////////////////////////
  // L2 CONTRACT METHODS ///////////////////////////////////////////////////////////////////////////////////////////////
  //////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

  /**
   * Fetches the sale offer details for a phunk on L2
   * @param hashId The hash ID of the phunk to check
   * @returns Promise resolving to the offer details, or null if error
   */
  async phunksOfferedForSaleL2(hashId: string): Promise<any> {
    try {
      const tokenId = await this.readTokenContractL2('hashToToken', [hashId]);
      const offer = await this.readMarketContractL2('phunksOfferedForSale', [tokenId]);
      return offer;
    } catch (error) {
      console.log('phunksOfferedForSaleL2', {hashId, error});
      return null;
    }
  }

  /**
   * Lists a phunk for sale on L2
   * @param hashId The hash ID of the phunk to list
   * @param value The sale price in ETH
   * @param address Optional specific address to sell to
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if address is invalid
   */
  async offerPhunkForSaleL2(
    hashId: string,
    value: number,
    address?: string,
    // revShare = 0
  ): Promise<string | undefined> {
    const tokenId = await this.readTokenContractL2('hashToToken', [hashId]);
    const weiValue = this.ethToWei(value);

    const isApproved = await this.readTokenContractL2(
      'isApprovedForAll',
      [getAccount(this.config).address, marketAddressL2]
    );

    if (!isApproved) {
      await this.writeTokenContractL2('setApprovalForAll', [marketAddressL2, true]);
    }

    if (address) {
      if (!isAddress(address)) throw new Error('Invalid address');
      return this.writeMarketContractL2('offerPhunkForSaleToAddress', [tokenId, weiValue, address]);
    } else {
      return this.writeMarketContractL2('offerPhunkForSale', [tokenId, weiValue]);
    }
  }

  /**
   * Purchases a phunk listed for sale on L2
   * @param hashId The hash ID of the phunk to buy
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if phunk is not for sale
   */
  async buyPhunkL2(hashId: string): Promise<string | undefined> {
    const tokenId = await this.readTokenContractL2('hashToToken', [hashId]);
    const offer = await this.readMarketContractL2('phunksOfferedForSale', [tokenId]);

    // console.log({tokenId, offer});
    if (!offer[0]) throw new Error('Phunk not for sale');

    const value = offer[3];
    await this.switchNetwork('l2');
    return this.writeMarketContractL2('buyPhunk', [tokenId], value);
  }

  /**
   * Cancels a phunk listing on L2
   * @param hashId The hash ID of the phunk listing to cancel
   * @returns Promise resolving to the transaction hash if successful
   */
  async phunkNoLongerForSaleL2(hashId: string): Promise<string | undefined> {
    const tokenId = await this.readTokenContractL2('hashToToken', [hashId]);
    return this.writeMarketContractL2('phunkNoLongerForSale', [tokenId]);
  }

  /**
   * Executes a write operation on the L2 marketplace contract
   * @param functionName The name of the contract function to call
   * @param args The arguments to pass to the function
   * @param value Optional value in wei to send with the transaction
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if contract is paused or in maintenance mode
   */
  async writeMarketContractL2(
    functionName: string,
    args: any[],
    value?: string
  ): Promise<string | undefined> {
    if (!functionName) return;
    await this.switchNetwork('l2');

    const chainId = getChainId(this.config);
    const walletClient = await getWalletClient(this.config, { chainId });

    const paused = await this.readMarketContractL2('paused', []);
    const { maintenance } = await firstValueFrom(this.globalConfig$);

    if (paused) throw new Error('Contract is paused');
    if (maintenance) throw new Error('In maintenance mode');

    const tx: any = {
      address: marketAddressL2 as `0x${string}`,
      abi: EtherPhunksNftMarketABI,
      functionName,
      args,
      account: walletClient?.account?.address as `0x${string}`,
    };
    if (value) tx.value = value;

    const { request } = await this.l2Client.simulateContract(tx);
    return await this.sendTransactionWithFallback(walletClient, request);
  }

  /**
   * Executes a write operation on the L2 token contract
   * @param functionName The name of the contract function to call
   * @param args The arguments to pass to the function
   * @param value Optional value in wei to send with the transaction
   * @returns Promise resolving to the transaction hash if successful
   * @throws Error if contract is paused or in maintenance mode
   */
  async writeTokenContractL2(
    functionName: string,
    args: any[],
    value?: string
  ): Promise<string | undefined> {
    if (!functionName) return;
    await this.switchNetwork('l2');

    const chainId = getChainId(this.config);
    const walletClient = await getWalletClient(this.config, { chainId });

    const paused = await this.readMarketContractL2('paused', []);
    const { maintenance } = await firstValueFrom(this.globalConfig$);

    if (paused) throw new Error('Contract is paused');
    if (maintenance) throw new Error('In maintenance mode');

    const tx: any = {
      address: bridgeAddressL2 as `0x${string}`,
      abi: EtherPhunksBridgeL2ABI,
      functionName,
      args,
      account: walletClient?.account?.address as `0x${string}`,
    };
    if (value) tx.value = value;

    const { request } = await this.l2Client.simulateContract(tx);
    return await this.sendTransactionWithFallback(walletClient, request);
  }

  /**
   * Reads data from the L2 marketplace contract
   * @param functionName The name of the contract function to call
   * @param args The arguments to pass to the function
   * @returns Promise resolving to the function result
   */
  async readMarketContractL2(functionName: any, args: (string | undefined)[]): Promise<any> {
    // console.log('l2client', this.l2Client);
    if (!this.l2Client?.chain) return null;
    const call: any = await this.l2Client.readContract({
      address: marketAddressL2 as `0x${string}`,
      abi: EtherPhunksNftMarketABI,
      functionName,
      args: args as any,
    });
    // console.log('readMarketContractL2', {functionName, args, call});
    return call;
  }

  /**
   * Reads data from the L2 token contract
   * @param functionName The name of the contract function to call
   * @param args The arguments to pass to the function
   * @returns Promise resolving to the function result
   */
  async readTokenContractL2(functionName: any, args: (string | undefined)[]): Promise<any> {
    // console.log('l2client', this.l2Client);
    if (!this.l2Client?.chain) return null;
    const call: any = await this.l2Client.readContract({
      address: bridgeAddressL2 as `0x${string}`,
      abi: EtherPhunksBridgeL2ABI,
      functionName,
      args: args as any,
    });
    // console.log('readTokenContractL2', {functionName, args, call});
    return call;
  }

  //////////////////////////////////
  // TXNS //////////////////////////
  //////////////////////////////////

  /**
   * Gets transaction details for a transaction on L1
   * @param hash The transaction hash to look up
   * @returns Promise resolving to the transaction details
   */
  async getTransactionL1(hash: string): Promise<any> {
    const transaction = await this.l1Client.getTransaction({ hash: hash as `0x${string}` });
    return transaction;
  }

  /**
   * Gets the transaction receipt for a transaction on L1
   * @param hash The transaction hash to get the receipt for
   * @returns Promise resolving to the transaction receipt if found
   */
  async getTransactionReceiptL1(hash: string): Promise<TransactionReceipt | undefined> {
    const receipt = await this.l1Client.getTransactionReceipt({ hash: hash as `0x${string}` });
    return receipt;
  }

  /**
   * Continuously polls for a transaction receipt until it is found
   * @param hash The transaction hash to poll for
   * @returns Promise resolving to the transaction receipt once found
   */
  pollReceipt(hash: string, maxWaitMs = 180_000): Promise<TransactionReceipt> {
    // Manually rotate between Alchemy (l1Client) and ankr (l1ReceiptClient) on each poll
    // so a sustained Alchemy 429 doesn't abort the wait.
    const clients = [this.l1Client, this.l1ReceiptClient];
    const deadline = Date.now() + maxWaitMs;
    let idx = 0;

    return new Promise((resolve, reject) => {
      const poll = async () => {
        if (Date.now() >= deadline) { reject(new Error('Transaction receipt timeout')); return; }
        const client = clients[idx++ % clients.length];
        try {
          const receipt = await client.getTransactionReceipt({ hash: hash as `0x${string}` });
          if (receipt) {
            // A mined-but-reverted tx is a failure, not a success (it was shown as "complete").
            if (receipt.status === 'reverted') { reject(new Error('Transaction reverted on-chain')); return; }
            resolve(receipt);
            return;
          }
        } catch {}
        setTimeout(poll, 5_000);
      };
      poll();
    });
  }

  //////////////////////////////////
  // INSCRIPTION ///////////////////
  //////////////////////////////////

  /**
   * Inscribes a data URI on L1
   * @param dataUri The data URI to inscribe
   * @returns Promise resolving to the transaction hash if successful
   * @ISSUE: https://github.com/MetaMask/metamask-extension/issues/32495
   */
  async inscribe(dataUri: string): Promise<`0x${string}` | null> {
    const chainId = getChainId(this.config);
    const walletClient = await getWalletClient(this.config, { chainId });

    const tx = await walletClient?.prepareTransactionRequest({
      to: walletClient.account.address,
      data: toHex(dataUri),
    });

    const hash = await this.sendTransactionWithFallback(walletClient, tx);
    return (hash as `0x${string}`) || null;
  }

  //////////////////////////////////
  // UTILS /////////////////////////
  //////////////////////////////////

  async writeContract(args: any) {
    const chainId = getChainId(this.config);
    const walletClient = await getWalletClient(this.config, { chainId });
    return await walletClient?.writeContract(args);
  }

  async signMessage(message: string): Promise<string> {
    const chainId = getChainId(this.config);
    const walletClient = await getWalletClient(this.config, { chainId });
    return await walletClient?.signMessage({
      account: walletClient?.account?.address as `0x${string}`,
      message
    });
  }

  /**
   * Gets the currently connected wallet address
   * @returns The connected address
   */
  getCurrentAddress(): `0x${string}` | undefined {
    const account = getAccount(this.config);
    return account.address;
  }

  /**
   * Gets the current block number on L1
   * @returns Promise resolving to the current block number
   */
  async getCurrentBlockL1(): Promise<number> {
    const blockNum = await this.l1Client.getBlockNumber();
    return Number(blockNum);
  }

  /**
   * Converts ETH amount to Wei
   * @param eth Amount in ETH to convert
   * @returns The amount in Wei as a bigint
   */
  ethToWei(eth: number): bigint {
    return parseEther(`${eth}`, 'wei');
  }

  /**
   * Converts Wei amount to ETH
   * @param wei Amount in Wei to convert
   * @returns The amount in ETH as a string
   */
  weiToEth(wei: any): string {
    return formatEther(wei);
  }

  /**
   * Verifies if a string is a valid Ethereum address or ENS name
   * @param address The address or ENS name to verify
   * @returns Promise resolving to the verified address or null if invalid
   */
  async verifyAddressOrEns(address: string | null): Promise<string | null> {
    try {
      if (!address) throw new Error('No address provided');

      address = address.toLowerCase();
      const isEns = address?.includes('.eth');
      const isAddress = this.verifyAddress(address);

      if (!isEns && !isAddress) throw new Error('Invalid Address');

      if (isEns) address = await this.getEnsOwner(address);
      else address = this.verifyAddress(address);

      if (!address) throw new Error('Invalid Address');
      return address;
    } catch (error) {
      console.log(error)
      return null;
    }
  }

  /**
   * Verifies if a string is a valid Ethereum address
   * @param address The address to verify
   * @returns The lowercase address if valid, null if invalid
   */
  verifyAddress(address: string | null): string | null {
    if (!address) return null;
    const valid = isAddress(address);
    if (valid) return address.toLowerCase();
    return null;
  }

  /**
   * Gets the Ethereum address associated with an ENS name
   * @param name The ENS name to lookup
   * @returns Promise resolving to the associated address
   */
  async getEnsOwner(name: string) {
    return await this.l1Client.getEnsAddress({ name });
  }

  /**
   * Gets the ENS name associated with an Ethereum address
   * @param address The address to lookup
   * @returns Promise resolving to the associated ENS name or null if not found
   */
  async getEnsFromAddress(address: string | null | undefined): Promise<string | null> {
    // only real wallet addresses (not tx hashes or placeholders), and never for crawlers
    if (!address || !/^0x[0-9a-f]{40}$/i.test(address) || /^0x0{40}$/i.test(address) || IS_BOT) return null;
    const key = address.toLowerCase();
    // each address is looked up once: kept for the visit (shared by every place it's shown) and in
    // the browser for a week, names and "no name" alike
    const known = this.ensCache().get(key);
    if (known && Date.now() - known.at < ENS_TTL_MS) return known.name;
    let p = this.ensInFlight.get(key);
    if (!p) {
      p = this.l1Client.getEnsName({ address: key as `0x${string}` })
        .then((name) => { this.rememberEns(key, name ?? null); return name ?? null; })
        .catch(() => null)
        .finally(() => this.ensInFlight.delete(key));
      this.ensInFlight.set(key, p);
    }
    return p;
  }

  private ensInFlight = new Map<string, Promise<string | null>>();
  private ensMap: Map<string, { name: string | null; at: number }> | null = null;
  private ensSaveTimer: ReturnType<typeof setTimeout> | undefined;
  private ensCache(): Map<string, { name: string | null; at: number }> {
    if (!this.ensMap) {
      this.ensMap = new Map();
      try {
        const saved = JSON.parse(localStorage.getItem(ENS_CACHE_KEY) || '{}');
        for (const [k, v] of Object.entries(saved)) if (Date.now() - (v as any).at < ENS_TTL_MS) this.ensMap.set(k, v as any);
      } catch { /* storage blocked: this visit only */ }
    }
    return this.ensMap;
  }
  private rememberEns(key: string, name: string | null) {
    this.ensCache().set(key, { name, at: Date.now() });
    clearTimeout(this.ensSaveTimer);
    this.ensSaveTimer = setTimeout(() => {
      try { localStorage.setItem(ENS_CACHE_KEY, JSON.stringify(Object.fromEntries(this.ensCache()))); } catch {}
    }, 1000);
  }

  /**
   * Gets the avatar associated with an ENS name
   * @param name The ENS name to lookup
   * @returns Promise resolving to the avatar URL or null if not found
   */
  async getEnsAvatar(name: string): Promise<string | null> {
    if (!name || IS_BOT) return null;
    // once per name per visit
    let p = this.ensAvatars.get(name);
    if (!p) {
      p = this.l1Client.getEnsAvatar({ name }).catch(() => null);
      this.ensAvatars.set(name, p);
    }
    return p;
  }
  private ensAvatars = new Map<string, Promise<string | null>>();

  // ─── Evolve / Devolve ─────────────────────────────────

  async readEvolveContract(functionName: string, args: any[] = []): Promise<any> {
    return await this.l1Client.readContract({
      address: evolveAddress as `0x${string}`,
      abi: EtherPhunksEvolveABI as any,
      functionName,
      args,
    } as any);
  }

  async evolvePhunk(hashId: string): Promise<string | undefined> {
    if (!evolveAddress) throw new Error('Evolve contract not configured');

    const pairId = await this.readEvolveContract('pairIdOf', [hashId]);
    const paid = await this.readEvolveContract('feePaid', [pairId]);
    let value = 0n;
    if (!paid) {
      value = await this.readEvolveContract('evolveFee') as bigint;
    }

    return await this.transferPhunk(hashId, evolveAddress, value);
  }

  async devolvePhunk(hashId: string): Promise<string | undefined> {
    if (!evolveAddress) throw new Error('Evolve contract not configured');
    return await this.transferPhunk(hashId, evolveAddress, 0n);
  }

  getEvolvePairedSlug(slug: string): string | null {
    return evolvePairs[slug] || null;
  }

  isEvolveSlug(slug: string): boolean {
    return slug in evolvePairs;
  }

  isOgEvolveSlug(slug: string): boolean {
    const paired = evolvePairs[slug];
    if (!paired) return false;
    return ogSlugs.includes(slug);
  }

  /**
   * Whether a 5% royalty applies to sales of this collection. The OG collections
   * (ogSlugs) trade through the legacy EtherPhunks market and carry no royalty;
   * everything else (ethsrocks + QuantumPhunks collections) does.
   */
  slugHasRoyalty(slug?: string | null): boolean {
    return !!slug && !ogSlugs.includes(slug);
  }

  private isOldMarketAddress(address?: string | null): boolean {
    if (!address) return false;
    return oldMarketAddressSet.has(address.toLowerCase());
  }
}
