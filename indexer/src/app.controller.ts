import { Body, Controller, Get, HttpException, HttpStatus, Logger, OnApplicationBootstrap, Post, Optional } from '@nestjs/common';
import { V67_IMAGE_FIXES } from '@/constants/v67-image-fixes';

import { ProcessingService } from '@/services/processing.service';
import { BlockProcessingQueue } from '@/modules/queue/queues/block-processing.queue';
import { StorageService } from '@/modules/storage/storage.service';
import { l1Client, v67NftAddress, v67Slug } from '@/constants/ethereum';
import { parseAbi } from 'viem';

const TOKEN_IMAGE_ABI = parseAbi(['function tokenImage(uint256 tokenId) view returns (string)']);
const MAX_IMAGE_BYTES = 120_000;

const HEALTH_BLOCK_GAP_THRESHOLD = Number(process.env.HEALTH_BLOCK_GAP_THRESHOLD || 10);
const HEALTH_CHAIN_ID = Number(process.env.CHAIN_ID);

@Controller('admin')
export class AppController implements OnApplicationBootstrap {

  constructor(
    private readonly processingSvc: ProcessingService,
    private readonly storageSvc: StorageService,
    @Optional() private readonly blockQueue: BlockProcessingQueue,
  ) {}

  /**
   * Health endpoint for Render. Returns 200 when the indexer is within
   * HEALTH_BLOCK_GAP_THRESHOLD blocks of chain head, 503 otherwise so
   * Render auto-restarts a stuck indexer.
   */
  @Get('health')
  async health(): Promise<{ ok: boolean; lastIndexed: number | null; head: number; gap: number; threshold: number; caches: { hashIds: number | null; comments: number | null } }> {
    let lastIndexed: number | null = null;
    let head = 0;
    try {
      const lastBlockRow = await this.storageSvc.getLastBlock(HEALTH_CHAIN_ID);
      lastIndexed = lastBlockRow === null ? null : Number(lastBlockRow) + 10;
      const chainHead = await l1Client.getBlockNumber();
      head = Number(chainHead);
    } catch (e: any) {
      throw new HttpException(
        { ok: false, error: e?.message || 'health check failed' },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const gap = lastIndexed === null ? 0 : head - lastIndexed;
    // caches: null means not loaded — the build predates them, or loading failed and every
    // lookup is hitting Supabase. Numbers mean they are live and misses cost nothing.
    const caches = this.storageSvc.cacheStatus();
    const body = { ok: gap <= HEALTH_BLOCK_GAP_THRESHOLD, lastIndexed, head, gap, threshold: HEALTH_BLOCK_GAP_THRESHOLD, caches };
    if (!body.ok) throw new HttpException(body, HttpStatus.SERVICE_UNAVAILABLE);
    return body;
  }

  /**
   * Reindexes a specific block.
   *
   * @param body - The request body containing the block number.
    * @returns A promise that resolves to the result of re-indexing the block.
   */
  @Post('reindex-block')
  async reindexBlock(@Body() body: { blockNumber: number }): Promise<void> {
    return await this.processingSvc.processBlock(body.blockNumber, false);
  }

  @Post('reindex-transaction')
  async reindexTransaction(@Body() body: { hash: `0x${string}` }): Promise<void> {
    return await this.processingSvc.processSingleTransaction(body.hash);
  }

  /**
   * On boot (a minute in, so startup isn't slowed): make sure every on-chain image fix in
   * V67_IMAGE_FIXES is also in the site's image storage. Files that already match are skipped,
   * so after the first run this only reads and compares. Set V67_IMAGE_SYNC_ON_BOOT=false to skip.
   */
  onApplicationBootstrap(): void {
    if (process.env.V67_IMAGE_SYNC_ON_BOOT === 'false' || !V67_IMAGE_FIXES.length) return;
    setTimeout(async () => {
      try {
        const r = await this.syncV67Images({ tokenIds: V67_IMAGE_FIXES });
        Logger.log(`v67 image sync: ${r.counts.updated} updated, ${r.counts.unchanged} already fine, ${r.counts.failed} failed`, 'AppController');
        for (const f of r.failed.slice(0, 10)) Logger.warn(`v67 image sync #${f.tokenId}: ${f.error}`, 'AppController');
      } catch (e: any) {
        Logger.error(`v67 image sync on boot failed: ${e?.message || e}`, 'AppController');
      }
    }, 60_000);
  }

  /**
   * Copies QuantumPhunks (v67) pictures from the NFT contract into the site's image storage.
   * For when an image was fixed on-chain (setTokenImage / setTokenImageBatch) and the site still
   * shows the old one. Reads each token's image from the contract, finds its row's image key (sha),
   * and replaces static/images/{sha}, reading it back to confirm. Already-matching files are left.
   *
   *   POST /admin/v67/sync-images   x-admin-key: …   { "tokenIds": [3, 6, 66], "dryRun": true }
   */
  @Post('v67/sync-images')
  async syncV67Images(@Body() body: { tokenIds: number[]; dryRun?: boolean }) {
    const ids = [...new Set((body?.tokenIds || []).map(Number))];
    if (!ids.length || ids.length > 300 || ids.some((n) => !Number.isInteger(n) || n < 0)) {
      throw new HttpException('tokenIds: 1–300 whole numbers', HttpStatus.BAD_REQUEST);
    }
    if (!v67NftAddress) throw new HttpException('v67 NFT address not configured', HttpStatus.SERVICE_UNAVAILABLE);
    const dryRun = body?.dryRun === true;
    const result = { dryRun, updated: [] as number[], wouldUpdate: [] as number[], unchanged: [] as number[], failed: [] as { tokenId: number; error: string }[] };

    for (const tokenId of ids) {
      try {
        const uri = await l1Client.readContract({
          address: v67NftAddress as `0x${string}`, abi: TOKEN_IMAGE_ABI, functionName: 'tokenImage', args: [BigInt(tokenId)],
        }) as string;
        const prefix = 'data:image/png;base64,';
        if (!uri?.startsWith(prefix)) throw new Error('on-chain image is not a base64 PNG');
        const png = Buffer.from(uri.slice(prefix.length), 'base64');
        if (!png.length || png.length > MAX_IMAGE_BYTES) throw new Error(`image size ${png.length} out of range`);
        if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('not a PNG');

        const row = await this.storageSvc.getEthscriptionBySlugAndTokenId(v67Slug, tokenId);
        if (!row?.sha) throw new Error('no row / image key for this token');

        const r = await this.storageSvc.putStaticImage(row.sha, png, dryRun);
        if (r === 'updated') result.updated.push(tokenId);
        else if (r === 'would-update') result.wouldUpdate.push(tokenId);
        else result.unchanged.push(tokenId);
      } catch (e: any) {
        result.failed.push({ tokenId, error: String(e?.message || e).slice(0, 200) });
      }
    }
    return { ...result, counts: { updated: result.updated.length, wouldUpdate: result.wouldUpdate.length, unchanged: result.unchanged.length, failed: result.failed.length } };
  }

  /**
   * Pauses the block queue.
   *
    * @returns A promise that resolves when the block queue is paused.
   */
  @Post('pause-block-queue')
  async pauseQueue(): Promise<void> {
    return await this.blockQueue.pauseQueue();
  }

  /**
   * Resumes the block queue.
   *
    * @returns A promise that resolves when the block queue is resumed.
   */
  @Post('resume-block-queue')
  async resumeQueue(): Promise<void> {
    return await this.blockQueue.resumeQueue();
  }
}
