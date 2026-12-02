import { expect } from 'chai';
import { ethers, upgrades } from 'hardhat';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';

// V67MutationHub hash-commit path: commitSlots (hash only) + claimMutationWithData (holder supplies the art in
// their own tx) + completeWithData (finish a paid-pending claim). Existing staged path is covered in QuantumPhunksV3.ts.

const V2 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV2.sol:CryptoPhunksV67V2';
const V3 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV3.sol:CryptoPhunksV67V3';
const ABI = ethers.AbiCoder.defaultAbiCoder();
const ETH = ethers.parseEther;

type Res = { chunks: string[]; keys: string[]; vals: string[] };
const res = (tag: string): Res => ({
  chunks: ['data:image/png;base64,' + tag],
  keys: ['Type', 'Mutation'],
  vals: ['Mutant', tag],
});
const bigRes = (tag: string): Res => ({
  chunks: ['data:image/png;base64,' + tag],
  keys: Array.from({ length: 30 }, (_, i) => `Key${i}`.padEnd(40, 'k')),
  vals: Array.from({ length: 30 }, (_, i) => `Val${i}`.padEnd(40, 'v')),
});
const hashOf = (offerId: number | bigint, r: Res) =>
  ethers.keccak256(ABI.encode(['uint256', 'string[]', 'string[]', 'string[]'], [offerId, r.chunks, r.keys, r.vals]));
const P = (o: any = {}) => ({
  label: 'Mutation', price: 0n, supply: 10n, startTime: 0, endTime: 0, walletCap: 0, pool: false,
  repeatable: false, eligAll: false, useList: false, allowlistRequired: false, traitKey: '', traitValue: '', ...o,
});
const attrs = async (c: any, id: number) => {
  const uri: string = await c.tokenURI(id);
  const json = JSON.parse(Buffer.from(uri.split(',')[1], 'base64').toString('utf8'));
  return json.attributes as { trait_type: string; value: string }[];
};
const claimData = (hub: any, who: any, offerId: number, tokenId: number, r: Res, o: any = {}) =>
  hub.connect(who).claimMutationWithData(offerId, tokenId, r.chunks, r.keys, r.vals, o);

async function deployFx() {
  const [owner, editor, treasury, a, b, c, d, stranger] = await ethers.getSigners();
  const F2 = await ethers.getContractFactory(V2);
  // V3 validation lives in the linked V67MetaCheck library (NFT code-size limit).
  const Lib = await ethers.getContractFactory('V67MetaCheck');
  const lib = await Lib.deploy(); await lib.waitForDeployment();
  const libs = { V67MetaCheck: await lib.getAddress() };
  const F3 = await ethers.getContractFactory(V3, { libraries: libs });
  const proxy: any = await upgrades.deployProxy(F2, ['CryptoPhunksV67', 'QPHUNK', treasury.address, owner.address], { kind: 'uups' });
  await proxy.waitForDeployment();
  const holders: Record<number, any> = { 1: a, 2: a, 3: b, 4: b, 5: c, 6: c, 7: d, 8: d };
  for (const [id, h] of Object.entries(holders)) {
    await (await proxy.ownerMint(h.address, id)).wait();
    await (await proxy.setTokenImage(id, 'data:image/png;base64,ORIG' + id)).wait();
    const type = [1, 2, 5, 7].includes(Number(id)) ? 'Turtle' : 'Zebra';
    await (await proxy.setTraits(id, ['Type'], [type])).wait();
  }
  const nft: any = await upgrades.upgradeProxy(await proxy.getAddress(), F3, { kind: 'uups', unsafeAllowLinkedLibraries: true });
  const Hub = await ethers.getContractFactory('V67MutationHub', { libraries: libs });
  const hub: any = await Hub.deploy(await nft.getAddress());
  await hub.waitForDeployment();
  await (await nft.setMutationHub(await hub.getAddress())).wait();
  return { nft, hub, owner, editor, treasury, a, b, c, d, stranger };
}

describe('V67MutationHub hash-commit path', () => {
  // ---------------------------------------------------------------- token-bound
  describe('token-bound committed slots', () => {
    async function withOffer() {
      const fx = await deployFx();
      await (await fx.hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait(); // offer 1
      return fx;
    }

    it('commitSlots stores only a hash; holder supplies the art, it is stored + applied in their tx', async () => {
      const { nft, hub, a } = await loadFixture(withOffer);
      const r = res('C1');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      const info = await hub.slotInfo(0);
      expect(info.revealed).to.equal(false);
      expect(info.resultHash).to.equal(hashOf(1, r));
      expect(await hub.openSlots(1)).to.equal(1n);
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1');

      await expect(claimData(hub, a, 1, 1, r, { value: ETH('0.05') }))
        .to.emit(hub, 'MutationClaimed').and.to.emit(hub, 'MutationApplied');
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      expect(await attrs(nft, 1)).to.deep.equal([{ trait_type: 'Type', value: 'Mutant' }, { trait_type: 'Mutation', value: 'C1' }]);
      expect((await hub.slotInfo(0)).status).to.equal(2n);
      expect(await hub.pendingCount()).to.equal(0n);
    });

    it('wrong image / traits / offer data revert and the slot stays unclaimed; correct data still works after', async () => {
      const { hub, nft, a } = await loadFixture(withOffer);
      const r = res('GOOD');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      const badImg = { ...r, chunks: ['data:image/png;base64,EVIL'] };
      const badKey = { ...r, keys: ['Type', 'Other'] };
      const badVal = { ...r, vals: ['Mutant', 'EVIL'] };
      for (const bad of [badImg, badKey, badVal]) {
        await expect(claimData(hub, a, 1, 1, bad, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      }
      expect(await hub.openSlots(1)).to.equal(1n);
      expect((await hub.slotInfo(0)).status).to.equal(0n);
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1');
      await expect(claimData(hub, a, 1, 1, r, { value: ETH('0.05') })).to.emit(hub, 'MutationApplied');
    });

    it('length-mismatched keys/vals revert; double-claim of token or slot is rejected', async () => {
      const { hub, a } = await loadFixture(withOffer);
      const r = res('D1');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      await expect(hub.connect(a).claimMutationWithData(1, 1, r.chunks, ['Type'], ['Mutant', 'x'], { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'LengthMismatch');
      await (await claimData(hub, a, 1, 1, r, { value: ETH('0.05') })).wait();
      await expect(claimData(hub, a, 1, 1, r, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token already used in offer');
      // token 2 has no slot even when it supplies the same data
      await expect(claimData(hub, a, 1, 2, r, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('no slot for token');
    });

    it('only the current holder; stranger and other holders are rejected', async () => {
      const { hub, a, b, stranger } = await loadFixture(withOffer);
      const r = res('H1');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      for (const w of [b, stranger]) {
        await expect(claimData(hub, w, 1, 1, r, { value: ETH('0.05') }))
          .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('not token holder');
      }
      await expect(claimData(hub, a, 1, 1, r, { value: ETH('0.05') })).to.emit(hub, 'MutationApplied');
    });

    it('commitSlots is admin-only, validates input, can re-commit an Open slot, refuses an Applied one', async () => {
      const { hub, stranger, a } = await loadFixture(withOffer);
      const r1 = res('V1'); const r2 = res('V2');
      await expect(hub.connect(stranger).commitSlots(1, [1], [hashOf(1, r1)])).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await expect(hub.commitSlots(1, [1, 2], [hashOf(1, r1)])).to.be.revertedWithCustomError(hub, 'LengthMismatch');
      await expect(hub.commitSlots(1, [1], [ethers.ZeroHash])).to.be.revertedWithCustomError(hub, 'BadParams');
      await (await hub.commitSlots(1, [1], [hashOf(1, r1)])).wait();
      await (await hub.commitSlots(1, [1], [hashOf(1, r2)])).wait(); // re-commit while Open
      expect(await hub.slotCount()).to.equal(1n);
      await expect(claimData(hub, a, 1, 1, r1, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await (await claimData(hub, a, 1, 1, r2, { value: ETH('0.05') })).wait();
      await expect(hub.commitSlots(1, [1], [hashOf(1, r1)])).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
    });

    it('slot locked to a wallet still binds a committed slot (lockSlot)', async () => {
      const { hub, a, b } = await loadFixture(withOffer);
      const r = res('LK');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      await (await hub.lockSlot(0, b.address)).wait();
      await expect(claimData(hub, a, 1, 1, r, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('slot locked to another wallet');
    });
  });

  // ---------------------------------------------------------------- pool
  describe('pool committed slots', () => {
    async function withPool() {
      const fx = await deployFx();
      await (await fx.hub.createOffer(P({ pool: true, eligAll: true, price: ETH('0.02'), supply: 3n }))).wait(); // offer 1
      const rs = [res('P1'), res('P2'), res('P3')];
      await (await fx.hub.commitSlots(1, [], rs.map((r) => hashOf(1, r)))).wait();
      return { ...fx, rs };
    }

    it('claimers get the queue in order; data must match the NEXT slot, never a chosen one', async () => {
      const { hub, nft, a, b, rs } = await loadFixture(withPool);
      // b tries to take slot 3 (the best one?) out of order: rejected
      await expect(claimData(hub, b, 1, 3, rs[2], { value: ETH('0.02') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(claimData(hub, a, 1, 1, rs[0], { value: ETH('0.02') })).to.emit(hub, 'MutationApplied');
      await expect(claimData(hub, b, 1, 3, rs[1], { value: ETH('0.02') })).to.emit(hub, 'MutationApplied');
      expect(await nft.tokenImage(1)).to.equal(rs[0].chunks[0]);
      expect(await nft.tokenImage(3)).to.equal(rs[1].chunks[0]);
    });

    it('two wallets racing for the same head slot: first wins, second reverts with the same data', async () => {
      const { hub, a, b, rs } = await loadFixture(withPool);
      await (await claimData(hub, a, 1, 1, rs[0], { value: ETH('0.02') })).wait();
      await expect(claimData(hub, b, 1, 3, rs[0], { value: ETH('0.02') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      expect(await hub.queueHead(1)).to.equal(1n);
      expect(await hub.openSlots(1)).to.equal(2n);
    });

    it('supply exhaustion closes the offer; eligibility and wallet cap still apply', async () => {
      const { hub, a, b, c, rs } = await loadFixture(withPool);
      await (await hub.updateOffer(1, ETH('0.02'), 0, 0, 1)).wait(); // cap 1 per wallet
      await (await claimData(hub, a, 1, 1, rs[0], { value: ETH('0.02') })).wait();
      await expect(claimData(hub, a, 1, 2, rs[1], { value: ETH('0.02') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('wallet cap reached');
      await (await claimData(hub, b, 1, 3, rs[1], { value: ETH('0.02') })).wait();
      await (await claimData(hub, c, 1, 5, rs[2], { value: ETH('0.02') })).wait();
      expect((await hub.getOffer(1)).closed).to.equal(true);
      expect(await hub.remainingSupply(1)).to.equal(0n);
    });

    it('trait-rule eligibility is enforced on the with-data path', async () => {
      const fx = await deployFx();
      const { hub, a, b } = fx;
      await (await hub.createOffer(P({ pool: true, price: 0n, supply: 2n, traitKey: 'Type', traitValue: 'Turtle' }))).wait();
      const rs = [res('T1'), res('T2')];
      await (await hub.commitSlots(1, [], rs.map((r) => hashOf(1, r)))).wait();
      await expect(claimData(hub, b, 1, 3, rs[0])) // token 3 is a Zebra
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token not eligible');
      await expect(claimData(hub, a, 1, 1, rs[0])).to.emit(hub, 'MutationApplied'); // token 1 is a Turtle, price 0
    });

    it('pool commitSlots rejects tokenIds and zero hashes', async () => {
      const { hub, rs } = await loadFixture(withPool);
      await expect(hub.commitSlots(1, [1], [hashOf(1, rs[0])])).to.be.revertedWithCustomError(hub, 'LengthMismatch');
      await expect(hub.commitSlots(1, [], [ethers.ZeroHash])).to.be.revertedWithCustomError(hub, 'BadParams');
    });
  });

  // ---------------------------------------------------------------- price, free list, fee routing
  describe('price, free list, fee routing', () => {
    async function withPriced() {
      const fx = await deployFx();
      await (await fx.hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait();
      const rs = [res('F1'), res('F2'), res('F3')];
      await (await fx.hub.commitSlots(1, [1, 3, 5], rs.map((r) => hashOf(1, r)))).wait();
      return { ...fx, rs };
    }

    it('underpay reverts; exact price and overpay both go to the royalty receiver by default', async () => {
      const { hub, treasury, a, b, rs } = await loadFixture(withPriced);
      await expect(claimData(hub, a, 1, 1, rs[0], { value: ETH('0.01') })).to.be.revertedWithCustomError(hub, 'WrongPayment');
      const t0 = await ethers.provider.getBalance(treasury.address);
      await (await claimData(hub, a, 1, 1, rs[0], { value: ETH('0.05') })).wait();
      expect((await ethers.provider.getBalance(treasury.address)) - t0).to.equal(ETH('0.05'));
      await (await claimData(hub, b, 1, 3, rs[1], { value: ETH('0.2') })).wait(); // overpay: no refund path
      expect((await ethers.provider.getBalance(treasury.address)) - t0).to.equal(ETH('0.25'));
    });

    it('payee override receives the fee; hub never holds ETH', async () => {
      const { hub, stranger, a, rs } = await loadFixture(withPriced);
      await (await hub.setPayee(stranger.address)).wait();
      const p0 = await ethers.provider.getBalance(stranger.address);
      await (await claimData(hub, a, 1, 1, rs[0], { value: ETH('0.05') })).wait();
      expect((await ethers.provider.getBalance(stranger.address)) - p0).to.equal(ETH('0.05'));
      expect(await ethers.provider.getBalance(await hub.getAddress())).to.equal(0n);
    });

    it('free-list wallet pays 0 (and may not send value); others still pay', async () => {
      const { hub, nft, a, b, rs } = await loadFixture(withPriced);
      await (await hub.setFreeMutation(1, [a.address], true)).wait();
      expect(await hub.claimPrice(1, a.address)).to.equal(0n);
      await expect(claimData(hub, a, 1, 1, rs[0], { value: 1n })).to.be.revertedWithCustomError(hub, 'WrongPayment');
      await (await claimData(hub, a, 1, 1, rs[0])).wait();
      expect(await nft.tokenImage(1)).to.equal(rs[0].chunks[0]);
      await expect(claimData(hub, b, 1, 3, rs[1])).to.be.revertedWithCustomError(hub, 'WrongPayment');
    });

    it('setOfferPrice is admin-only; a new price applies to new claims and never touches paid ones', async () => {
      const { hub, nft, treasury, editor, stranger, a, b, rs } = await loadFixture(withPriced);
      await expect(hub.connect(stranger).setOfferPrice(1, 1n)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await (await claimData(hub, a, 1, 1, rs[0], { value: ETH('0.05') })).wait(); // paid at 0.05
      await (await nft.setMetadataEditor(editor.address)).wait();
      const t0 = await ethers.provider.getBalance(treasury.address);
      await (await hub.connect(editor).setOfferPrice(1, ETH('0.5'))).wait();
      expect(await ethers.provider.getBalance(treasury.address)).to.equal(t0);          // nothing moves
      expect((await hub.slotInfo(0)).status).to.equal(2n);                                // paid claim stays Applied
      await expect(claimData(hub, b, 1, 3, rs[1], { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'WrongPayment');
      await (await claimData(hub, b, 1, 3, rs[1], { value: ETH('0.5') })).wait();
      await (await hub.setOfferPrice(1, 0)).wait();
      expect(await hub.claimPrice(1, a.address)).to.equal(0n);
    });
  });

  // ---------------------------------------------------------------- paid-pending safety
  describe('paid-pending safety', () => {
    async function pendingBig() {
      const fx = await deployFx();
      const { hub, a } = fx;
      await (await hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait();
      const big = bigRes('BIG');
      await (await hub.commitSlots(1, [1], [hashOf(1, big)])).wait();
      const tx = await claimData(hub, a, 1, 1, big, { value: ETH('0.05'), gasLimit: 15_000_000 });
      const rc = await tx.wait();
      return { ...fx, big, rc };
    }

    it('an apply that cannot finish inside the claim leaves it paid-pending with data stored; applyMutation finishes it', async () => {
      const { nft, hub, treasury, a, big, rc } = await loadFixture(pendingBig);
      const names = rc!.logs.map((l: any) => { try { return hub.interface.parseLog(l)?.name; } catch { return null; } });
      expect(names).to.include('MutationClaimed');
      expect(names).to.include('MutationPending');
      expect(names).to.not.include('MutationApplied');
      const t = await hub.tokenMutation(1);
      expect(t.pending).to.equal(true);
      expect(t.revealed).to.equal(true);               // data went on-chain in the claim tx
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1');
      const bal = await ethers.provider.getBalance(treasury.address);
      await (await hub.connect(a).applyMutation(1, { gasLimit: 15_000_000 })).wait();
      expect(await ethers.provider.getBalance(treasury.address)).to.equal(bal); // no second payment
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
      expect(await hub.pendingCount()).to.equal(0n);
    });

    it('plain claim on a hash-only slot is paid-pending (unrevealed); holder finishes with completeWithData', async () => {
      const fx = await deployFx();
      const { nft, hub, a, b, stranger } = fx;
      await (await hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait();
      const r = res('BLIND');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      await (await hub.connect(a).claimMutation(1, 1, hashOf(1, r), { value: ETH('0.05'), gasLimit: 3_000_000 })).wait();
      expect((await hub.tokenMutation(1)).pending).to.equal(true);
      expect((await hub.tokenMutation(1)).revealed).to.equal(false);
      await expect(hub.connect(a).applyMutation(1)).to.be.revertedWithCustomError(hub, 'NotRevealed');
      const bad = res('EVIL');
      await expect(hub.connect(a).completeWithData(1, bad.chunks, bad.keys, bad.vals)).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(hub.connect(stranger).completeWithData(1, r.chunks, r.keys, r.vals)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await expect(hub.connect(b).completeWithData(1, r.chunks, r.keys, r.vals)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await (await hub.connect(a).completeWithData(1, r.chunks, r.keys, r.vals, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      expect(await hub.pendingCount()).to.equal(0n);
      await expect(hub.connect(a).completeWithData(1, r.chunks, r.keys, r.vals)).to.be.revertedWithCustomError(hub, 'NothingPending');
    });

    it('owner/editor and (after a sale) the new holder can complete; completion works after metadataFrozen', async () => {
      const fx = await deployFx();
      const { nft, hub, editor, owner, a, b } = fx;
      await (await hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait();
      await (await nft.setMetadataEditor(editor.address)).wait();
      const r = res('FRZ');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      await (await hub.connect(a).claimMutation(1, 1, ethers.ZeroHash, { value: ETH('0.05'), gasLimit: 3_000_000 })).wait();
      await (await nft.freezeMetadataForever()).wait();
      // new claims and admin staging are blocked, but the paid mutation can still complete
      await expect(hub.commitSlots(1, [3], [hashOf(1, r)])).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(claimData(hub, b, 1, 3, r, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('metadata frozen');
      await (await hub.connect(editor).completeWithData(1, r.chunks, r.keys, r.vals, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      void owner;
    });

    it('pending token sold mid-pending: new holder completes, old holder cannot; no transfer lock', async () => {
      const fx = await deployFx();
      const { nft, hub, a, b } = fx;
      await (await hub.createOffer(P({ price: 0n, supply: 5n }))).wait();
      const r = res('SOLD');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      await (await hub.connect(a).claimMutation(1, 1, ethers.ZeroHash, { gasLimit: 3_000_000 })).wait();
      await (await nft.connect(a).transferFrom(a.address, b.address, 1)).wait();
      await expect(hub.connect(a).completeWithData(1, r.chunks, r.keys, r.vals)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await (await hub.connect(b).completeWithData(1, r.chunks, r.keys, r.vals, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
    });

    it('stored data that drifted from the snapshot is repaired by completeWithData (hash-checked)', async () => {
      const { hub, nft, a, big } = await loadFixture(pendingBig);
      await (await hub.connect(a).completeWithData(1, big.chunks, big.keys, big.vals, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
    });
  });

  // ---------------------------------------------------------------- mixed offers
  describe('mixed offers (staged + committed) at once', () => {
    it('a staged token-bound Turtle offer and a committed pool Zebra offer run in parallel', async () => {
      const { hub, nft, a, b } = await deployFx();
      await (await hub.createOffers([
        P({ label: 'Turtle staged', price: ETH('0.01'), supply: 2n }),                                                            // offer 1: token-bound, staged
        P({ label: 'Zebra committed', pool: true, price: ETH('0.02'), supply: 2n, traitKey: 'Type', traitValue: 'Zebra' }),     // offer 2: pool, hash-only
      ])).wait();
      const staged = res('TURTLE-1');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, staged.chunks, staged.keys, staged.vals)).wait();
      const zebras = [res('Z1'), res('Z2')];
      await (await hub.commitSlots(2, [], zebras.map((r) => hashOf(2, r)))).wait();

      await (await hub.connect(a).claimMutation(1, 1, hashOf(1, staged), { value: ETH('0.01') })).wait();       // staged path
      await (await claimData(hub, b, 2, 3, zebras[0], { value: ETH('0.02') })).wait();                          // committed path
      expect(await nft.tokenImage(1)).to.equal(staged.chunks[0]);
      expect(await nft.tokenImage(3)).to.equal(zebras[0].chunks[0]);
      expect(await hub.remainingSupply(1)).to.equal(0n);
      expect(await hub.remainingSupply(2)).to.equal(1n);
      // a token already mutated cannot take a second mutation from the other offer (not repeatable)
      await expect(claimData(hub, b, 2, 3, zebras[1], { value: ETH('0.02') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token already used in offer');
    });

    it('claimMutationWithData also works on an already-staged (revealed) slot without rewriting the art', async () => {
      const { hub, nft, a } = await deployFx();
      await (await hub.createOffer(P({ price: 0n, supply: 2n }))).wait();
      const r = res('STG');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, r.chunks, r.keys, r.vals)).wait();
      await (await claimData(hub, a, 1, 1, r)).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
    });
  });

  // ---------------------------------------------------------------- recommitSlot / cancelSlot
  describe('recommitSlot and cancelSlot (unclaimed slots only)', () => {
    async function bound() {
      const fx = await deployFx();
      await (await fx.hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait(); // offer 1, token-bound
      return fx;
    }
    async function pool() {
      const fx = await deployFx();
      await (await fx.hub.createOffer(P({ pool: true, eligAll: true, price: 0n, supply: 3n }))).wait(); // offer 1
      const rs = [res('Q1'), res('Q2'), res('Q3')];
      await (await fx.hub.commitSlots(1, [], rs.map((r) => hashOf(1, r)))).wait();
      return { ...fx, rs };
    }

    it('wrong hash, then recommit, then the correct data claims; slot id / reserved token / lock unchanged', async () => {
      const { hub, nft, a, b } = await loadFixture(bound);
      const good = res('GOOD'); const typo = res('TYPO');
      await (await hub.commitSlots(1, [1], [hashOf(1, typo)])).wait();
      await (await hub.lockSlot(0, a.address)).wait();
      await expect(claimData(hub, a, 1, 1, good, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(hub.recommitSlot(0, hashOf(1, good))).to.emit(hub, 'SlotRecommitted').withArgs(0, hashOf(1, good));
      const info = await hub.slotInfo(0);
      expect(info.resultHash).to.equal(hashOf(1, good));
      expect(info.reservedToken).to.equal(1n);
      expect(info.lockedTo).to.equal(a.address);
      expect(await hub.slotCount()).to.equal(1n);
      await expect(claimData(hub, b, 1, 1, good, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'CannotClaim');
      await expect(claimData(hub, a, 1, 1, typo, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(claimData(hub, a, 1, 1, good, { value: ETH('0.05') })).to.emit(hub, 'MutationApplied');
      expect(await nft.tokenImage(1)).to.equal(good.chunks[0]);
    });

    it('recommit drops stale staged data: old art can no longer be applied, revealSlot re-fills against the new hash', async () => {
      const { hub, nft, a } = await loadFixture(bound);
      const oldR = res('OLD'); const newR = res('NEW');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, oldR.chunks, oldR.keys, oldR.vals)).wait();
      await (await hub.recommitSlot(0, hashOf(1, newR))).wait();
      expect((await hub.slotInfo(0)).revealed).to.equal(false);
      await expect(claimData(hub, a, 1, 1, oldR, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(hub.revealSlot(0, oldR.chunks, oldR.keys, oldR.vals)).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await (await hub.revealSlot(0, newR.chunks, newR.keys, newR.vals)).wait();
      await (await claimData(hub, a, 1, 1, newR, { value: ETH('0.05') })).wait();
      expect(await nft.tokenImage(1)).to.equal(newR.chunks[0]);
    });

    it('recommit validates input and is admin-only', async () => {
      const { hub, stranger, editor, nft } = await loadFixture(bound);
      const r = res('X');
      await (await hub.commitSlots(1, [1], [hashOf(1, r)])).wait();
      await expect(hub.connect(stranger).recommitSlot(0, hashOf(1, r))).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await expect(hub.recommitSlot(0, ethers.ZeroHash)).to.be.revertedWithCustomError(hub, 'BadParams');
      await expect(hub.recommitSlot(9, hashOf(1, r))).to.be.revertedWithCustomError(hub, 'NoSuchSlot');
      await (await nft.setMetadataEditor(editor.address)).wait();
      await expect(hub.connect(editor).recommitSlot(0, hashOf(1, r))).to.emit(hub, 'SlotRecommitted');
    });

    it('recommit and cancel revert on a paid slot (applied and pending) and on a cancelled slot', async () => {
      const { hub, a, b } = await loadFixture(bound);
      await (await hub.updateOffer(1, 0, 0, 0, 0)).wait(); // price 0
      const r = res('PAID'); const h = res('HOLD');
      await (await hub.commitSlots(1, [1, 3, 4], [hashOf(1, r), hashOf(1, h), hashOf(1, h)])).wait();
      await (await claimData(hub, a, 1, 1, r)).wait(); // slot 0 applied
      await (await hub.connect(b).claimMutation(1, 3, ethers.ZeroHash)).wait(); // slot 1: unrevealed -> paid, pending
      expect((await hub.slotInfo(1)).status).to.equal(1n);
      for (const id of [0, 1]) {
        await expect(hub.recommitSlot(id, hashOf(1, h))).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
        await expect(hub.cancelSlot(id)).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
      }
      await (await hub.cancelSlot(2)).wait();
      await expect(hub.cancelSlot(2)).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
      await expect(hub.recommitSlot(2, hashOf(1, h))).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
      await expect(hub.revealSlot(2, h.chunks, h.keys, h.vals)).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
      await expect(hub.lockSlot(2, a.address)).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
    });

    it('cancel frees the token (bound): nothing to claim, then a fresh slot can be committed and claimed', async () => {
      const { hub, nft, a, stranger } = await loadFixture(bound);
      const r1 = res('C1'); const r2 = res('C2');
      await (await hub.commitSlots(1, [1], [hashOf(1, r1)])).wait();
      await expect(hub.connect(stranger).cancelSlot(0)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await expect(hub.cancelSlot(0)).to.emit(hub, 'SlotCancelled').withArgs(0, 1, 1);
      expect(await hub.slotOfToken(1, 1)).to.equal(0n);
      expect((await hub.slotInfo(0)).status).to.equal(3n);
      const [ok, reason] = await hub.canClaim(1, 1, a.address);
      expect(ok).to.equal(false); expect(reason).to.equal('no slot for token');
      await expect(claimData(hub, a, 1, 1, r1, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'CannotClaim');
      await (await hub.commitSlots(1, [1], [hashOf(1, r2)])).wait();
      expect(await hub.slotCount()).to.equal(2n);
      await expect(claimData(hub, a, 1, 1, r1, { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(claimData(hub, a, 1, 1, r2, { value: ETH('0.05') })).to.emit(hub, 'MutationApplied');
      expect(await nft.tokenImage(1)).to.equal(r2.chunks[0]);
    });

    it('cancelled pool slot is skipped by the queue; everyone else keeps their order (middle and head)', async () => {
      const { hub, a, b, c, rs } = await loadFixture(pool);
      await (await hub.cancelSlot(1)).wait(); // middle
      expect(await hub.queueHead(1)).to.equal(0n);
      await (await claimData(hub, a, 1, 1, rs[0])).wait();
      await expect(claimData(hub, b, 1, 3, rs[1])).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(claimData(hub, b, 1, 3, rs[2])).to.emit(hub, 'MutationApplied');
      expect(await hub.queueHead(1)).to.equal(3n);
      const [ok, reason] = await hub.canClaim(1, 5, c.address);
      expect(ok).to.equal(false); expect(reason).to.equal('no slots left');
    });

    it('cancelling the head slot advances the head to the next live slot', async () => {
      const { hub, a, rs } = await loadFixture(pool);
      await (await hub.cancelSlot(0)).wait();
      await (await hub.cancelSlot(1)).wait();
      expect(await hub.queueHead(1)).to.equal(2n);
      await expect(claimData(hub, a, 1, 1, rs[0])).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(claimData(hub, a, 1, 1, rs[2])).to.emit(hub, 'MutationApplied');
    });

    it('supply math: remainingSupply = min(supply cap, open slots) and cancel lowers open slots', async () => {
      const { hub } = await loadFixture(pool); // supply 3, 3 slots
      expect(await hub.openSlots(1)).to.equal(3n);
      expect(await hub.remainingSupply(1)).to.equal(3n);
      await (await hub.cancelSlot(2)).wait();
      expect(await hub.openSlots(1)).to.equal(2n);
      expect(await hub.remainingSupply(1)).to.equal(2n);
      // supply cap below the slot count: cancelling a spare slot does not lower what can still be sold
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 2n }))).wait(); // offer 2
      const rs = [res('S1'), res('S2'), res('S3')];
      await (await hub.commitSlots(2, [], rs.map((r) => hashOf(2, r)))).wait();
      expect(await hub.remainingSupply(2)).to.equal(2n);
      await (await hub.cancelSlot(5)).wait();
      expect(await hub.remainingSupply(2)).to.equal(2n);
      await (await hub.cancelSlot(4)).wait();
      expect(await hub.remainingSupply(2)).to.equal(1n);
    });

    it('metadataFrozen blocks both (unpaid admin edits); paid pending can still finish', async () => {
      const { hub, nft, a } = await loadFixture(bound);
      await (await hub.updateOffer(1, 0, 0, 0, 0)).wait();
      const r = res('FRZ');
      await (await hub.commitSlots(1, [1, 3], [hashOf(1, r), hashOf(1, r)])).wait();
      await (await hub.connect(a).claimMutation(1, 1, ethers.ZeroHash)).wait(); // paid, pending (hash-only)
      await (await nft.freezeMetadataForever()).wait();
      await expect(hub.recommitSlot(1, hashOf(1, r))).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.cancelSlot(1)).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await (await hub.connect(a).completeWithData(1, r.chunks, r.keys, r.vals)).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
    });
  });
});
