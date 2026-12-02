import { expect } from 'chai';
import { ethers, upgrades, network, artifacts } from 'hardhat';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';

// v67 NFT V3 upgrade: upgrade/metadata freezes, metadataEditor role, and the V67MutationHub
// (paid, holder-consented mutation offers: token-bound + pool slots, anti-snipe, eligibility, delivery guarantees).

const V2 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV2.sol:CryptoPhunksV67V2';
const V3 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV3.sol:CryptoPhunksV67V3';
const ABI = ethers.AbiCoder.defaultAbiCoder();
const ZERO32 = ethers.ZeroHash;
const ETH = ethers.parseEther;

type Res = { chunks: string[]; keys: string[]; vals: string[] };
const res = (tag: string, extra = 0): Res => ({
  chunks: ['data:image/png;base64,' + tag],
  keys: ['Type', 'Mutation', ...Array.from({ length: extra }, (_, i) => 'K' + i)],
  vals: ['Mutant', tag, ...Array.from({ length: extra }, (_, i) => 'V' + i + 'x'.repeat(40))],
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

async function deployV2AndUpgrade() {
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
  await (await proxy.setDescription('orig desc')).wait();
  await upgrades.validateUpgrade(F2, F3, { kind: 'uups', unsafeAllowLinkedLibraries: true });
  const nft: any = await upgrades.upgradeProxy(await proxy.getAddress(), F3, { kind: 'uups', unsafeAllowLinkedLibraries: true });
  const Hub = await ethers.getContractFactory('V67MutationHub', { libraries: libs });
  const hub: any = await Hub.deploy(await nft.getAddress());
  await hub.waitForDeployment();
  await (await nft.setMutationHub(await hub.getAddress())).wait();
  return { nft, hub, F3, owner, editor, treasury, a, b, c, d, stranger };
}

describe('CryptoPhunksV67V3 + V67MutationHub', () => {
  // ---------------------------------------------------------------- upgrade from V2
  describe('upgrade from V2', () => {
    it('passes validateUpgrade and preserves owners, images, traits, description', async () => {
      const { nft, a, b } = await loadFixture(deployV2AndUpgrade);
      expect(await nft.ownerOf(1)).to.equal(a.address);
      expect(await nft.ownerOf(3)).to.equal(b.address);
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1');
      expect(await nft.description()).to.equal('orig desc');
      expect(await nft.hasTrait(1, 'Type', 'Turtle')).to.equal(true);
      expect(await nft.hasTrait(3, 'Type', 'Zebra')).to.equal(true);
      expect(await attrs(nft, 3)).to.deep.equal([{ trait_type: 'Type', value: 'Zebra' }]);
      expect(await nft.totalSupply()).to.equal(8n);
      expect(await nft.upgradesFrozen()).to.equal(false);
      expect(await nft.metadataFrozen()).to.equal(false);
      expect(await nft.metadataEditor()).to.equal(ethers.ZeroAddress);
    });
  });

  // ---------------------------------------------------------------- freezes
  describe('freeze flags', () => {
    it('freezeUpgradesForever is one-way and blocks only upgrades; mutate still works', async () => {
      const { nft, F3, owner, stranger } = await loadFixture(deployV2AndUpgrade);
      const impl1 = await F3.deploy();
      await expect(nft.connect(stranger).freezeUpgradesForever()).to.be.reverted;
      // pre-freeze an upgrade works
      await (await nft.upgradeToAndCall(await impl1.getAddress(), '0x')).wait();
      await expect(nft.freezeUpgradesForever()).to.emit(nft, 'UpgradesFrozen').withArgs(owner.address);
      expect(await nft.upgradesFrozen()).to.equal(true);
      await expect(nft.freezeUpgradesForever()).to.be.revertedWithCustomError(nft, 'UpgradesAreFrozen');
      const impl2 = await F3.deploy();
      await expect(nft.upgradeToAndCall(await impl2.getAddress(), '0x')).to.be.revertedWithCustomError(nft, 'UpgradesAreFrozen');
      // mutate works after the upgrade freeze
      await (await nft.setTokenImage(1, 'data:image/png;base64,POSTFREEZE')).wait();
      await (await nft.setTraits(1, ['Type', 'X'], ['Turtle', 'Y'])).wait();
      await (await nft.setDescription('still editable')).wait();
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,POSTFREEZE');
      expect(await attrs(nft, 1)).to.have.length(2);
    });

    it('freezeMetadataForever is one-way, owner-only, and blocks every image/trait/description/background/animated/provenance setter (owner and editor)', async () => {
      const { nft, hub, owner, editor, stranger } = await loadFixture(deployV2AndUpgrade);
      await (await nft.setMetadataEditor(editor.address)).wait();
      await expect(nft.connect(editor).freezeMetadataForever()).to.be.reverted;
      await expect(nft.connect(stranger).freezeMetadataForever()).to.be.reverted;
      await expect(nft.freezeMetadataForever()).to.emit(nft, 'MetadataFrozen').withArgs(owner.address);
      await expect(nft.freezeMetadataForever()).to.be.revertedWithCustomError(nft, 'MetadataIsFrozen');
      const h32 = ethers.zeroPadValue('0x01', 32);
      for (const who of [owner, editor]) {
        const n = nft.connect(who);
        const calls: Promise<any>[] = [
          n.setTokenImage(1, 'x'), n.setTokenImageBatch([1], ['x']), n.clearTokenImage(1), n.addTokenImageChunk(1, 'x'),
          n.setDescription('x'), n.setTraits(1, ['a'], ['b']), n.batchSetTraits([1], [['a']], [['b']]),
          n.setTokenHashId(1, h32), n.setTokenSha(1, h32), n.batchSetProvenance([1], [h32], [h32]),
          n.setAnimated([1], true), n.setBackgroundColor('112233'),
        ];
        for (const call of calls) await expect(call).to.be.revertedWithCustomError(nft, 'MetadataIsFrozen');
      }
      // hub cannot be swapped after the freeze, collection-level setters stay owner-only and unaffected
      await expect(nft.setMutationHub(owner.address)).to.be.revertedWithCustomError(nft, 'MetadataIsFrozen');
      await (await nft.setContractURI('data:application/json,{}')).wait();
      await (await nft.setRoyaltyRate(367)).wait();
      const [, bps] = await nft.royaltyInfo(1, 10000);
      expect(bps).to.equal(367n);
      await expect(hub.createOffer(P())).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
    });
  });

  // ---------------------------------------------------------------- editor role
  describe('metadataEditor', () => {
    it('editor can mutate, a stranger cannot, and the editor survives an owner renounce', async () => {
      const { nft, owner, editor, stranger } = await loadFixture(deployV2AndUpgrade);
      await expect(nft.connect(stranger).setMetadataEditor(editor.address)).to.be.reverted;
      await expect(nft.setMetadataEditor(editor.address)).to.emit(nft, 'MetadataEditorSet').withArgs(editor.address);
      await (await nft.connect(editor).setTokenImage(1, 'data:image/png;base64,BYEDITOR')).wait();
      await (await nft.connect(editor).batchSetTraits([1, 2], [['Type'], ['Type']], [['Zebra'], ['Zebra']])).wait();
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,BYEDITOR');
      await expect(nft.connect(stranger).setTokenImage(1, 'x')).to.be.revertedWithCustomError(nft, 'NotAuthorized');
      // editor cannot touch owner-only settings
      await expect(nft.connect(editor).setRoyaltyRate(100)).to.be.reverted;
      await expect(nft.connect(editor).setMetadataEditor(stranger.address)).to.be.reverted;
      // owner renounces: editor keeps working, owner is gone
      await (await nft.renounceOwnership()).wait();
      expect(await nft.owner()).to.equal(ethers.ZeroAddress);
      await (await nft.connect(editor).setTokenImage(2, 'data:image/png;base64,AFTERRENOUNCE')).wait();
      expect(await nft.tokenImage(2)).to.equal('data:image/png;base64,AFTERRENOUNCE');
      await expect(nft.setTokenImage(2, 'x')).to.be.reverted; // ex-owner is nobody now
      void owner;
    });

    it('renounceMetadataEditor zeroes the role for good (editor or owner may call it)', async () => {
      const { nft, owner, editor, stranger } = await loadFixture(deployV2AndUpgrade);
      await (await nft.setMetadataEditor(editor.address)).wait();
      await expect(nft.connect(stranger).renounceMetadataEditor()).to.be.revertedWithCustomError(nft, 'NotAuthorized');
      await expect(nft.connect(editor).renounceMetadataEditor()).to.emit(nft, 'MetadataEditorRenounced').withArgs(editor.address);
      expect(await nft.metadataEditor()).to.equal(ethers.ZeroAddress);
      expect(await nft.metadataEditorRenounced()).to.equal(true);
      await expect(nft.connect(editor).setTokenImage(1, 'x')).to.be.revertedWithCustomError(nft, 'NotAuthorized');
      await expect(nft.setMetadataEditor(editor.address)).to.be.revertedWithCustomError(nft, 'EditorRenounced');
      await (await nft.setTokenImage(1, 'data:image/png;base64,OWNERSTILL')).wait(); // owner still mutates
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,OWNERSTILL');
      void owner;
    });

    it('owner can also renounce the editor role', async () => {
      const { nft, editor } = await loadFixture(deployV2AndUpgrade);
      await (await nft.setMetadataEditor(editor.address)).wait();
      await (await nft.renounceMetadataEditor()).wait();
      expect(await nft.metadataEditor()).to.equal(ethers.ZeroAddress);
    });

    it('the hub hook is callable only by the hub', async () => {
      const { nft, owner, editor } = await loadFixture(deployV2AndUpgrade);
      await (await nft.setMetadataEditor(editor.address)).wait();
      await expect(nft.hubApplyMutation(1, [], ['a'], ['b'])).to.be.revertedWithCustomError(nft, 'NotAuthorized');
      await expect(nft.connect(editor).hubApplyMutation(1, [], ['a'], ['b'])).to.be.revertedWithCustomError(nft, 'NotAuthorized');
      void owner;
    });
  });

  // ---------------------------------------------------------------- token-bound slots
  describe('token-bound offers', () => {
    async function withOffer() {
      const fx = await deployV2AndUpgrade();
      const { hub } = fx;
      await (await hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait(); // offer 1
      return fx;
    }

    it('stage -> holder claims with the hash -> applied, paid to royalty receiver, slot consumed', async () => {
      const { nft, hub, treasury, a } = await loadFixture(withOffer);
      const r = res('M1');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, r.chunks, r.keys, r.vals)).wait();
      const h = hashOf(1, r);
      const before = await ethers.provider.getBalance(treasury.address);
      await expect(hub.connect(a).claimMutation(1, 1, h, { value: ETH('0.05') }))
        .to.emit(hub, 'MutationClaimed').and.to.emit(hub, 'MutationApplied');
      expect((await ethers.provider.getBalance(treasury.address)) - before).to.equal(ETH('0.05'));
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      expect(await attrs(nft, 1)).to.deep.equal([{ trait_type: 'Type', value: 'Mutant' }, { trait_type: 'Mutation', value: 'M1' }]);
      const info = await hub.slotInfo(0);
      expect(info.status).to.equal(2n); // Applied
      expect(info.claimedToken).to.equal(1n);
      expect((await hub.tokenMutation(1)).pending).to.equal(false);
      expect(await hub.pendingCount()).to.equal(0n);
    });

    it('payee override receives the payment; overpay goes to the payee; no refund', async () => {
      const { hub, a, stranger } = await loadFixture(withOffer);
      await expect(hub.connect(stranger).setPayee(stranger.address)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await (await hub.setPayee(stranger.address)).wait();
      const r = res('M1');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, r.chunks, r.keys, r.vals)).wait();
      const before = await ethers.provider.getBalance(stranger.address);
      await (await hub.connect(a).claimMutation(1, 1, hashOf(1, r), { value: ETH('0.2') })).wait();
      expect((await ethers.provider.getBalance(stranger.address)) - before).to.equal(ETH('0.2'));
    });

    it('rejects underpayment, non-holder, wrong hash; never double-claims a token or a slot', async () => {
      const { hub, a, b } = await loadFixture(withOffer);
      const r = res('M1');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, r.chunks, r.keys, r.vals)).wait();
      const h = hashOf(1, r);
      await expect(hub.connect(a).claimMutation(1, 1, h, { value: ETH('0.01') })).to.be.revertedWithCustomError(hub, 'WrongPayment');
      await expect(hub.connect(b).claimMutation(1, 1, h, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('not token holder');
      await expect(hub.connect(a).claimMutation(1, 1, ethers.id('other'), { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(hub.connect(a).claimMutation(1, 2, h, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('no slot for token');
      await (await hub.connect(a).claimMutation(1, 1, h, { value: ETH('0.05') })).wait();
      await expect(hub.connect(a).claimMutation(1, 1, h, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token already used in offer');
      // a different token cannot take the consumed slot either: re-staging an Applied slot is refused
      const r2 = res('M2');
      await expect(hub.stageToken(1, 1, ethers.ZeroAddress, r2.chunks, r2.keys, r2.vals)).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
    });

    it('open slot can be re-staged before sale (result changes, hash changes)', async () => {
      const { nft, hub, a } = await loadFixture(withOffer);
      const r1 = res('OLD'); const r2 = res('NEW');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, r1.chunks, r1.keys, r1.vals)).wait();
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, r2.chunks, r2.keys, r2.vals)).wait();
      expect(await hub.openSlots(1)).to.equal(1n);
      await expect(hub.connect(a).claimMutation(1, 1, hashOf(1, r1), { value: ETH('0.05') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await (await hub.connect(a).claimMutation(1, 1, hashOf(1, r2), { value: ETH('0.05') })).wait();
      expect(await nft.tokenImage(1)).to.equal(r2.chunks[0]);
    });

    it('first come first served: two wallets race for the last slot, the second is rejected', async () => {
      const { hub, nft, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ price: ETH('0.01'), supply: 1n }))).wait();
      for (const id of [1, 3]) {
        const r = res('R' + id);
        await (await hub.stageToken(1, id, ethers.ZeroAddress, r.chunks, r.keys, r.vals)).wait();
      }
      await (await hub.connect(a).claimMutation(1, 1, hashOf(1, res('R1')), { value: ETH('0.01') })).wait();
      expect(await hub.remainingSupply(1)).to.equal(0n);
      await expect(hub.connect(b).claimMutation(1, 3, hashOf(1, res('R3')), { value: ETH('0.01') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('sold out');
      expect(await nft.tokenImage(3)).to.equal('data:image/png;base64,ORIG3');
      expect((await hub.getOffer(1)).closed).to.equal(true);
    });

    it('slot locked to a wallet: only that wallet (as holder) can claim; lock can be set later', async () => {
      const { hub, nft, a, b } = await loadFixture(withOffer);
      const r = res('LOCKED');
      await (await hub.stageToken(1, 1, b.address, r.chunks, r.keys, r.vals)).wait();
      const h = hashOf(1, r);
      await expect(hub.connect(a).claimMutation(1, 1, h, { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('slot locked to another wallet');
      await (await nft.connect(a).transferFrom(a.address, b.address, 1)).wait();
      await (await hub.connect(b).claimMutation(1, 1, h, { value: ETH('0.05') })).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      // lockSlot on another open slot
      const r3 = res('L2');
      await (await hub.stageToken(1, 2, ethers.ZeroAddress, r3.chunks, r3.keys, r3.vals)).wait();
      await (await hub.lockSlot(1, b.address)).wait();
      await expect(hub.connect(a).claimMutation(1, 2, hashOf(1, r3), { value: ETH('0.05') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('slot locked to another wallet');
    });

    it('stageMutationBatch fills many token-bound slots at once', async () => {
      const { hub } = await loadFixture(withOffer);
      const rs = [res('B1'), res('B2'), res('B3')];
      await (await hub.stageMutationBatch(1, [1, 2, 3], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals))).wait();
      expect(await hub.slotCount()).to.equal(3n);
      expect(await hub.openSlots(1)).to.equal(3n);
      expect((await hub.slotInfo(2)).reservedToken).to.equal(3n);
      await expect(hub.stageMutationBatch(1, [1, 2], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals)))
        .to.be.revertedWithCustomError(hub, 'LengthMismatch');
    });
  });

  // ---------------------------------------------------------------- pool slots
  describe('pool offers', () => {
    async function withPool() {
      const fx = await deployV2AndUpgrade();
      const { hub } = fx;
      await (await hub.createOffer(P({ pool: true, eligAll: true, price: ETH('0.1'), supply: 2n }))).wait(); // offer 1
      const rs = [res('P0'), res('P1'), res('P2')];
      await (await hub.stageMutationBatch(1, [], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals))).wait();
      return { ...fx, rs };
    }

    it('claimers get slots in the fixed queue order (no choosing); supply exhausts; third is rejected', async () => {
      const { hub, nft, a, b, c, rs } = await loadFixture(withPool);
      expect(await hub.queueLength(1)).to.equal(3n);
      await (await hub.connect(b).claimMutation(1, 3, ZERO32, { value: ETH('0.1') })).wait(); // b first -> P0
      await (await hub.connect(a).claimMutation(1, 1, ZERO32, { value: ETH('0.1') })).wait(); // a second -> P1
      expect(await nft.tokenImage(3)).to.equal(rs[0].chunks[0]);
      expect(await nft.tokenImage(1)).to.equal(rs[1].chunks[0]);
      expect((await hub.slotInfo(0)).claimedToken).to.equal(3n);
      expect((await hub.slotInfo(1)).claimedToken).to.equal(1n);
      await expect(hub.connect(c).claimMutation(1, 5, ZERO32, { value: ETH('0.1') }))
        .to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('sold out');
      expect(await hub.queueHead(1)).to.equal(2n);
      expect(await hub.remainingSupply(1)).to.equal(0n);
    });

    it('expectedHash, when given, must equal the next slot in line', async () => {
      const { hub, b, rs } = await loadFixture(withPool);
      await expect(hub.connect(b).claimMutation(1, 3, hashOf(1, rs[1]), { value: ETH('0.1') })).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await (await hub.connect(b).claimMutation(1, 3, hashOf(1, rs[0]), { value: ETH('0.1') })).wait();
    });

    it('rejects a pool queue running dry', async () => {
      const { hub, a, b, c } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n }))).wait();
      const r = res('ONLY');
      await (await hub.stagePool(1, r.chunks, r.keys, r.vals)).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      expect(await hub.remainingSupply(1)).to.equal(0n);
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('no slots left');
      void c;
    });

    it('wrong mode calls are refused', async () => {
      const { hub } = await loadFixture(withPool);
      const r = res('X');
      await expect(hub.stageToken(1, 1, ethers.ZeroAddress, r.chunks, r.keys, r.vals)).to.be.revertedWithCustomError(hub, 'WrongMode');
      await (await hub.createOffer(P())).wait(); // offer 2 = token-bound
      await expect(hub.stagePool(2, r.chunks, r.keys, r.vals)).to.be.revertedWithCustomError(hub, 'WrongMode');
      await expect(hub.commitPoolBatch(2, [ethers.id('x')])).to.be.revertedWithCustomError(hub, 'WrongMode');
    });

    it('commit-reveal: queue holds hashes only; claim before reveal is paid-pending; reveal must match; then apply', async () => {
      const { hub, nft, a, b, stranger } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, price: ETH('0.1'), supply: 2n }))).wait();
      const rs = [res('H0'), res('H1')];
      await (await hub.commitPoolBatch(1, rs.map((r) => hashOf(1, r)))).wait();
      expect((await hub.slotInfo(0)).revealed).to.equal(false);
      await (await hub.connect(a).claimMutation(1, 1, ZERO32, { value: ETH('0.1'), gasLimit: 3_000_000 })).wait();
      await (await hub.connect(b).claimMutation(1, 3, ZERO32, { value: ETH('0.1'), gasLimit: 3_000_000 })).wait();
      expect((await hub.tokenMutation(1)).pending).to.equal(true);
      expect((await hub.tokenMutation(1)).revealed).to.equal(false);
      expect(await hub.pendingCount()).to.equal(2n);
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1'); // not applied yet
      await expect(hub.connect(a).applyMutation(1)).to.be.revertedWithCustomError(hub, 'NotRevealed');
      // reveal: only admin, and only the committed data
      await expect(hub.connect(stranger).revealSlot(0, rs[0].chunks, rs[0].keys, rs[0].vals)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await expect(hub.revealSlot(0, rs[1].chunks, rs[1].keys, rs[1].vals)).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await (await hub.revealSlot(0, rs[0].chunks, rs[0].keys, rs[0].vals)).wait();
      await (await hub.revealSlot(1, rs[1].chunks, rs[1].keys, rs[1].vals)).wait();
      await (await hub.connect(a).applyMutation(1)).wait();
      await (await hub.connect(b).applyMutation(3)).wait();
      expect(await nft.tokenImage(1)).to.equal(rs[0].chunks[0]); // a claimed first -> H0
      expect(await nft.tokenImage(3)).to.equal(rs[1].chunks[0]);
      expect(await hub.pendingCount()).to.equal(0n);
    });
  });

  // ---------------------------------------------------------------- eligibility, allowlists, free
  describe('eligibility, allowlist lock, free list', () => {
    it('trait rule (Type=Turtle): turtles can claim, zebras cannot; canClaim explains why', async () => {
      const { hub, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, traitKey: 'Type', traitValue: 'Turtle', supply: 5n }))).wait();
      const rs = [res('T0'), res('T1')];
      await (await hub.stageMutationBatch(1, [], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals))).wait();
      const zebra = await hub.canClaim(1, 3, b.address);
      expect(zebra.ok).to.equal(false);
      expect(zebra.reason).to.equal('token not eligible');
      expect((await hub.canClaim(1, 1, a.address)).ok).to.equal(true);
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token not eligible');
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
    });

    it('explicit token list (set/remove in batch) and OR-combination with a trait rule', async () => {
      const { hub, b, a } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, useList: true, supply: 5n }))).wait(); // list only
      await (await hub.createOffer(P({ pool: true, useList: true, traitKey: 'Type', traitValue: 'Turtle', supply: 5n }))).wait(); // list OR turtle
      const r = res('L');
      for (const id of [1, 2]) await (await hub.stagePool(id, r.chunks, r.keys, r.vals)).wait();
      expect((await hub.canClaim(1, 3, b.address)).reason).to.equal('token not eligible');
      await (await hub.setEligibleTokensBatch(1, [3, 4], true)).wait();
      expect((await hub.canClaim(1, 3, b.address)).ok).to.equal(true);
      await (await hub.setEligibleTokensBatch(1, [3], false)).wait();
      expect((await hub.canClaim(1, 3, b.address)).ok).to.equal(false);
      expect((await hub.canClaim(1, 4, b.address)).ok).to.equal(true);
      // combo: turtle by trait, zebra only if listed
      expect((await hub.canClaim(2, 1, a.address)).ok).to.equal(true);
      expect((await hub.canClaim(2, 3, b.address)).ok).to.equal(false);
      await (await hub.setEligibleTokensBatch(2, [3], true)).wait();
      expect((await hub.canClaim(2, 3, b.address)).ok).to.equal(true);
    });

    it('no eligibility criteria at all means nobody can claim a pool offer', async () => {
      const { hub, a } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true }))).wait();
      const r = res('N');
      await (await hub.stagePool(1, r.chunks, r.keys, r.vals)).wait();
      expect((await hub.canClaim(1, 1, a.address)).reason).to.equal('token not eligible');
    });

    it('allowlist locks an offer to chosen wallets; free list is independent (restricted+free, restricted+paid, open+free)', async () => {
      const { hub, nft, a, b, c } = await loadFixture(deployV2AndUpgrade);
      // offer 1: restricted (allowlist) — a: allowed+free, b: allowed+paid, c: not allowed
      await (await hub.createOffer(P({ pool: true, eligAll: true, allowlistRequired: true, price: ETH('0.1'), supply: 5n }))).wait();
      // offer 2: open to all; c is free there
      await (await hub.createOffer(P({ pool: true, eligAll: true, price: ETH('0.1'), supply: 5n }))).wait();
      const rs = [res('A0'), res('A1'), res('A2')];
      for (const id of [1, 2]) await (await hub.stageMutationBatch(id, [], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals))).wait();
      await (await hub.setAllowlistBatch(1, [a.address, b.address], true)).wait();
      await (await hub.setFreeMutation(1, [a.address, c.address], true)).wait(); // c is free but NOT allowed on offer 1
      await (await hub.setFreeMutation(2, [c.address], true)).wait();
      expect(await hub.claimPrice(1, a.address)).to.equal(0n);
      expect(await hub.claimPrice(1, b.address)).to.equal(ETH('0.1'));
      // c: free but locked out of offer 1
      await expect(hub.connect(c).claimMutation(1, 5, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('wallet not allowed');
      // a: restricted+free pays nothing, and may not send value
      await expect(hub.connect(a).claimMutation(1, 1, ZERO32, { value: 1n })).to.be.revertedWithCustomError(hub, 'WrongPayment');
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      // b: restricted+paid
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32)).to.be.revertedWithCustomError(hub, 'WrongPayment');
      await (await hub.connect(b).claimMutation(1, 3, ZERO32, { value: ETH('0.1') })).wait();
      // c: open+free on offer 2
      await (await hub.connect(c).claimMutation(2, 5, ZERO32)).wait();
      expect(await nft.tokenImage(5)).to.equal(rs[0].chunks[0]);
      // free claims still consume supply
      expect((await hub.getOffer(1)).supply).to.equal(3n);
      // removing from the allowlist re-locks
      await (await hub.setAllowlistBatch(1, [b.address], false)).wait();
      expect((await hub.canClaim(1, 4, b.address)).reason).to.equal('wallet not allowed');
    });
  });

  // ---------------------------------------------------------------- multiple offers, uniqueness
  describe('multiple live offers and uniqueness', () => {
    it('Turtle-only and Zebra-only offers live at once, created in one batch tx, each with its own supply/price/queue', async () => {
      const { hub, nft, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffers([
        P({ label: 'Turtle', pool: true, traitKey: 'Type', traitValue: 'Turtle', price: ETH('0.1'), supply: 1n }),
        P({ label: 'Zebra', pool: true, traitKey: 'Type', traitValue: 'Zebra', price: ETH('0.2'), supply: 3n }),
      ])).wait();
      expect(await hub.offerCount()).to.equal(2n);
      const t = [res('TURTLE0')]; const z = [res('ZEBRA0'), res('ZEBRA1')];
      await (await hub.stageMutationBatch(1, [], t.map((r) => r.chunks), t.map((r) => r.keys), t.map((r) => r.vals))).wait();
      await (await hub.stageMutationBatch(2, [], z.map((r) => r.chunks), z.map((r) => r.keys), z.map((r) => r.vals))).wait();
      expect(await hub.remainingSupply(1)).to.equal(1n);
      expect(await hub.remainingSupply(2)).to.equal(2n); // min(supply 3, slots 2)
      // cross-eligibility is rejected both ways
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32, { value: ETH('0.1') })).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token not eligible');
      await expect(hub.connect(a).claimMutation(2, 1, ZERO32, { value: ETH('0.2') })).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token not eligible');
      await (await hub.connect(a).claimMutation(1, 1, ZERO32, { value: ETH('0.1') })).wait();
      await (await hub.connect(b).claimMutation(2, 3, ZERO32, { value: ETH('0.2') })).wait();
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,TURTLE0');
      expect(await nft.tokenImage(3)).to.equal('data:image/png;base64,ZEBRA0');
      expect(await hub.remainingSupply(1)).to.equal(0n);
      expect(await hub.remainingSupply(2)).to.equal(1n);
    });

    it('same token across two offers: blocked unless the second offer is repeatable; same offer never twice', async () => {
      const { hub, nft, a } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffers([
        P({ pool: true, eligAll: true, supply: 5n }),                    // 1
        P({ pool: true, eligAll: true, supply: 5n }),                    // 2 not repeatable
        P({ pool: true, eligAll: true, supply: 5n, repeatable: true }),  // 3 repeatable
      ])).wait();
      for (const id of [1, 2, 3, 3]) {
        const r = res('S' + id + Math.random().toString(36).slice(2, 6));
        await (await hub.stagePool(id, r.chunks, r.keys, r.vals)).wait();
      }
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      await expect(hub.connect(a).claimMutation(2, 1, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token already mutated');
      await expect(hub.connect(a).claimMutation(1, 1, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token already used in offer');
      // other token of the same wallet is unaffected
      await (await hub.connect(a).claimMutation(2, 2, ZERO32)).wait();
      // repeatable offer lets token 1 mutate again, but only once per offer
      await (await hub.connect(a).claimMutation(3, 1, ZERO32)).wait();
      await expect(hub.connect(a).claimMutation(3, 1, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token already used in offer');
      expect((await attrs(nft, 1)).find((x) => x.trait_type === 'Mutation')!.value).to.match(/^S3/);
    });

    it('a token with a pending mutation cannot start another; each slot goes to exactly one token', async () => {
      const { hub, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffers([P({ pool: true, eligAll: true, supply: 5n, repeatable: true }), P({ pool: true, eligAll: true, supply: 5n, repeatable: true })])).wait();
      const r0 = res('Q0'); const r1 = res('Q1'); const r2 = res('Q2');
      await (await hub.commitPoolBatch(1, [hashOf(1, r0)])).wait();     // unrevealed -> stays pending
      await (await hub.stagePool(2, r1.chunks, r1.keys, r1.vals)).wait();
      await (await hub.stagePool(2, r2.chunks, r2.keys, r2.vals)).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      await expect(hub.connect(a).claimMutation(2, 1, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('token has pending mutation');
      await (await hub.connect(b).claimMutation(2, 3, ZERO32)).wait();
      await (await hub.connect(a).claimMutation(2, 2, ZERO32)).wait();
      expect((await hub.slotInfo(1)).claimedToken).to.equal(3n);
      expect((await hub.slotInfo(2)).claimedToken).to.equal(2n);
      expect((await hub.slotInfo(0)).claimedToken).to.equal(1n);
    });
  });

  // ---------------------------------------------------------------- anti-snipe
  describe('anti-snipe', () => {
    it('claims revert before startTime and after endTime', async () => {
      const { hub, a, b } = await loadFixture(deployV2AndUpgrade);
      const now = await time.latest();
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n, startTime: now + 1000, endTime: now + 5000 }))).wait();
      const rs = [res('W0'), res('W1')];
      await (await hub.stageMutationBatch(1, [], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals))).wait();
      await expect(hub.connect(a).claimMutation(1, 1, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('not started');
      expect((await hub.canClaim(1, 1, a.address)).reason).to.equal('not started');
      await time.increaseTo(now + 1100);
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      await time.increaseTo(now + 6000);
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('ended');
    });

    it('updateOffer can move the window / price / cap; bad windows rejected', async () => {
      const { hub, a } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n }))).wait();
      await expect(hub.updateOffer(1, 0, 100, 50, 0)).to.be.revertedWithCustomError(hub, 'BadParams');
      const now = await time.latest();
      await (await hub.updateOffer(1, ETH('1'), now + 500, 0, 2)).wait();
      const o = await hub.getOffer(1);
      expect(o.price).to.equal(ETH('1')); expect(o.walletCap).to.equal(2n);
      expect((await hub.canClaim(1, 1, a.address)).reason).to.equal('not started');
    });

    it('per-wallet cap is enforced per offer', async () => {
      const { hub, a } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n, walletCap: 1 }))).wait();
      const rs = [res('C0'), res('C1')];
      await (await hub.stageMutationBatch(1, [], rs.map((r) => r.chunks), rs.map((r) => r.keys), rs.map((r) => r.vals))).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      await expect(hub.connect(a).claimMutation(1, 2, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('wallet cap reached');
      expect(await hub.walletClaims(1, a.address)).to.equal(1n);
    });

    it('claim requires the current token owner at execution (sold token: old owner rejected, new owner ok)', async () => {
      const { hub, nft, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n }))).wait();
      const r = res('O');
      await (await hub.stagePool(1, r.chunks, r.keys, r.vals)).wait();
      await (await nft.connect(a).transferFrom(a.address, b.address, 1)).wait();
      await expect(hub.connect(a).claimMutation(1, 1, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('not token holder');
      await (await hub.connect(b).claimMutation(1, 1, ZERO32)).wait();
    });

    it('pause blocks claims, resuming restores them, and pausing never blocks completing a paid mutation', async () => {
      const { hub, nft, a, b, stranger } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n }))).wait();
      const r = res('PZ'); const r2 = res('PZ2');
      await (await hub.commitPoolBatch(1, [hashOf(1, r)])).wait();
      await (await hub.stagePool(1, r2.chunks, r2.keys, r2.vals)).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait(); // pending (unrevealed)
      await expect(hub.connect(stranger).pauseOffer(1, true)).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await expect(hub.pauseOffer(1, true)).to.emit(hub, 'OfferPaused').withArgs(1, true);
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('paused');
      // paid mutation still completes while paused
      await (await hub.revealSlot(0, r.chunks, r.keys, r.vals)).wait();
      await (await hub.connect(a).applyMutation(1)).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      await (await hub.pauseOffer(1, false)).wait();
      await (await hub.connect(b).claimMutation(1, 3, ZERO32)).wait();
    });
  });

  // ---------------------------------------------------------------- delivery guarantees
  describe('delivery: paid claims can always complete (no refund path)', () => {
    async function pendingBig() {
      const fx = await deployV2AndUpgrade();
      const { hub, a } = fx;
      await (await hub.createOffer(P({ price: ETH('0.05'), supply: 5n }))).wait();
      const big = bigRes('BIG');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, big.chunks, big.keys, big.vals, { gasLimit: 15_000_000 })).wait();
      const claim = await hub.connect(a).claimMutation(1, 1, hashOf(1, big), { value: ETH('0.05'), gasLimit: 6_000_000 });
      const rc = await claim.wait();
      return { ...fx, big, rc };
    }

    it('an oversized result: claim succeeds as "paid, pending"; holder retries without paying again', async () => {
      const { nft, hub, treasury, a, big, rc } = await loadFixture(pendingBig);
      const names = rc!.logs.map((l: any) => { try { return hub.interface.parseLog(l)?.name; } catch { return null; } });
      expect(names).to.include('MutationClaimed');
      expect(names).to.include('MutationPending');
      expect(names).to.not.include('MutationApplied');
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1'); // not changed yet
      const t = await hub.tokenMutation(1);
      expect(t.pending).to.equal(true); expect(t.revealed).to.equal(true);
      expect(await hub.pendingCount()).to.equal(1n);
      const bal = await ethers.provider.getBalance(treasury.address);
      await (await hub.connect(a).applyMutation(1, { gasLimit: 15_000_000 })).wait();
      expect(await ethers.provider.getBalance(treasury.address)).to.equal(bal); // no second payment
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
      expect((await attrs(nft, 1))).to.have.length(30);
      expect((await hub.tokenMutation(1)).pending).to.equal(false);
      expect(await hub.pendingCount()).to.equal(0n);
      await expect(hub.connect(a).applyMutation(1)).to.be.revertedWithCustomError(hub, 'NothingPending');
    });

    it('owner/editor can finish it after the holder\'s own apply failed; a stranger cannot', async () => {
      const { nft, hub, editor, stranger, a, big } = await loadFixture(pendingBig);
      await (await nft.setMetadataEditor(editor.address)).wait();
      // the holder's retry with too little gas fails (state unchanged, still pending)
      await expect(hub.connect(a).applyMutation(1, { gasLimit: 800_000 })).to.be.reverted;
      expect((await hub.tokenMutation(1)).pending).to.equal(true);
      await expect(hub.connect(stranger).applyMutation(1, { gasLimit: 15_000_000 })).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await (await hub.connect(editor).applyMutation(1, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
    });

    it('the owner can finish it too, repeatedly callable until it completes', async () => {
      const { nft, hub, owner, a, big } = await loadFixture(pendingBig);
      await expect(hub.connect(a).applyMutation(1, { gasLimit: 700_000 })).to.be.reverted;
      await expect(hub.connect(owner).applyMutation(1, { gasLimit: 900_000 })).to.be.reverted;
      await (await hub.connect(owner).applyMutation(1, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
    });

    it('no transfer lock: a pending token can be sold; the NEW holder finishes it, the old one cannot', async () => {
      const { nft, hub, a, b, big } = await loadFixture(pendingBig);
      await (await nft.connect(a).transferFrom(a.address, b.address, 1)).wait();
      await expect(hub.connect(a).applyMutation(1, { gasLimit: 15_000_000 })).to.be.revertedWithCustomError(hub, 'NotAuthorized');
      await (await hub.connect(b).applyMutation(1, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
      expect(await nft.ownerOf(1)).to.equal(b.address);
    });

    it('staged data tampering is rejected: re-staging a paid slot with different data fails; same data repairs', async () => {
      const { nft, hub, editor, a, big } = await loadFixture(pendingBig);
      await (await nft.setMetadataEditor(editor.address)).wait();
      const evil = bigRes('EVIL');
      await expect(hub.connect(editor).revealSlot(0, evil.chunks, evil.keys, evil.vals)).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      await expect(hub.stageToken(1, 1, ethers.ZeroAddress, evil.chunks, evil.keys, evil.vals)).to.be.revertedWithCustomError(hub, 'SlotNotOpen');
      // re-staging the SAME result (matches the snapshot) is accepted
      await (await hub.connect(editor).revealSlot(0, big.chunks, big.keys, big.vals, { gasLimit: 15_000_000 })).wait();
      await (await hub.connect(a).applyMutation(1, { gasLimit: 15_000_000 })).wait();
      expect(await nft.tokenImage(1)).to.equal(big.chunks[0]);
      void editor;
    });

    it('apply verifies the stored data against the claim snapshot; corrupted storage is rejected, re-stage-to-match repairs it', async () => {
      const { nft, hub, a, editor } = await loadFixture(deployV2AndUpgrade);
      await (await nft.setMetadataEditor(editor.address)).wait();
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 2n }))).wait();
      const r = res('SNAP');
      await (await hub.commitPoolBatch(1, [hashOf(1, r)])).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait(); // paid, pending, unrevealed
      await (await hub.connect(editor).revealSlot(0, r.chunks, r.keys, r.vals)).wait();
      // corrupt keys[0] of slot 0 directly in storage (simulates stored data drifting from the snapshot)
      const info = await artifacts.getBuildInfo('contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksMutationHub.sol:V67MutationHub');
      const layout = info!.output.contracts['contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksMutationHub.sol']['V67MutationHub'] as any;
      const slotsBase = BigInt(layout.storageLayout.storage.find((s: any) => s.label === '_slots').slot);
      const structBase = BigInt(ethers.keccak256(ABI.encode(['uint256', 'uint256'], [0, slotsBase])));
      const keysSlot = structBase + 7n;                     // Slot.keys (offerId,reservedToken,claimedToken,[lockedTo,status,bound,revealed],resultHash,snapshot,imageChunks,keys,vals)
      const elem0 = BigInt(ethers.keccak256(ABI.encode(['uint256'], [keysSlot])));
      const tampered = ethers.zeroPadValue(ethers.concat([ethers.toUtf8Bytes('Tampered'), new Uint8Array(23), Uint8Array.of(16)]), 32);
      await network.provider.send('hardhat_setStorageAt', [await hub.getAddress(), ethers.toQuantity(elem0), tampered]);
      await expect(hub.connect(a).applyMutation(1)).to.be.revertedWithCustomError(hub, 'ResultMismatch');
      expect(await nft.tokenImage(1)).to.equal('data:image/png;base64,ORIG1');
      // repair: the owner/editor re-stage the SAME promised result, then anyone authorised applies
      await (await hub.connect(editor).revealSlot(0, r.chunks, r.keys, r.vals)).wait();
      await (await hub.connect(a).applyMutation(1)).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      expect((await attrs(nft, 1))[0]).to.deep.equal({ trait_type: 'Type', value: 'Mutant' });
    });

    it('a paid mutation still completes after metadataFrozen (new claims, offers and staging do not)', async () => {
      const { nft, hub, owner, a, b, stranger } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n }))).wait();
      const r = res('FRZ'); const r2 = res('FRZ2');
      await (await hub.commitPoolBatch(1, [hashOf(1, r)])).wait();
      await (await hub.stagePool(1, r2.chunks, r2.keys, r2.vals)).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait(); // paid, pending (unrevealed)
      await (await nft.freezeMetadataForever()).wait();
      // everything unpaid is frozen
      await expect(hub.connect(b).claimMutation(1, 3, ZERO32)).to.be.revertedWithCustomError(hub, 'CannotClaim').withArgs('metadata frozen');
      await expect(hub.createOffer(P())).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.stagePool(1, r2.chunks, r2.keys, r2.vals)).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.setFreeMutation(1, [b.address], true)).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.setAllowlistBatch(1, [b.address], true)).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.setEligibleTokensBatch(1, [3], true)).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.updateOffer(1, 0, 0, 0, 0)).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(hub.commitPoolBatch(1, [ethers.id('z')])).to.be.revertedWithCustomError(hub, 'MetadataIsFrozen');
      await expect(nft.setTokenImage(1, 'x')).to.be.revertedWithCustomError(nft, 'MetadataIsFrozen');
      // but the paid one completes: reveal (matches commit) then apply
      await (await hub.revealSlot(0, r.chunks, r.keys, r.vals)).wait();
      await (await hub.connect(a).applyMutation(1)).wait();
      expect(await nft.tokenImage(1)).to.equal(r.chunks[0]);
      // close/pause remain available after the freeze
      await (await hub.pauseOffer(1, true)).wait();
      await (await hub.closeOffer(1)).wait();
      void owner; void stranger;
    });

    it('a pending transfer is not locked: no _update restriction exists for pending tokens', async () => {
      const { nft, hub, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ pool: true, eligAll: true, supply: 5n }))).wait();
      await (await hub.commitPoolBatch(1, [hashOf(1, res('NL'))])).wait();
      await (await hub.connect(a).claimMutation(1, 1, ZERO32)).wait();
      expect((await hub.tokenMutation(1)).pending).to.equal(true);
      await (await nft.connect(a).transferFrom(a.address, b.address, 1)).wait();
      expect(await nft.ownerOf(1)).to.equal(b.address);
    });
  });

  // ---------------------------------------------------------------- views
  describe('frontend views', () => {
    it('getOffer / remainingSupply / canClaim reasons / claimPrice / tokenMutation / slotInfo / queue', async () => {
      const { hub, a, b } = await loadFixture(deployV2AndUpgrade);
      await (await hub.createOffer(P({ label: 'Turtles', pool: true, traitKey: 'Type', traitValue: 'Turtle', price: ETH('0.3'), supply: 4n, walletCap: 2 }))).wait();
      const r = res('V0');
      await (await hub.stagePool(1, r.chunks, r.keys, r.vals)).wait();
      const o = await hub.getOffer(1);
      expect(o.label).to.equal('Turtles'); expect(o.price).to.equal(ETH('0.3')); expect(o.supply).to.equal(4n);
      expect(o.traitKey).to.equal('Type'); expect(o.traitValue).to.equal('Turtle');
      expect(o.pool).to.equal(true); expect(o.exists).to.equal(true); expect(o.paused).to.equal(false);
      expect(await hub.remainingSupply(1)).to.equal(1n);
      expect(await hub.remainingSupply(99)).to.equal(0n);
      expect((await hub.canClaim(99, 1, a.address)).reason).to.equal('no such offer');
      expect((await hub.canClaim(1, 999, a.address)).reason).to.equal('no such token');
      expect((await hub.canClaim(1, 1, b.address)).reason).to.equal('not token holder');
      expect((await hub.canClaim(1, 1, a.address)).ok).to.equal(true);
      expect(await hub.claimPrice(1, a.address)).to.equal(ETH('0.3'));
      expect((await hub.tokenMutation(1)).pending).to.equal(false);
      expect(await hub.queueLength(1)).to.equal(1n);
      expect(await hub.queueSlot(1, 0)).to.equal(0n);
      const s = await hub.slotInfo(0);
      expect(s.offerId).to.equal(1n); expect(s.status).to.equal(0n); expect(s.revealed).to.equal(true);
      expect(s.resultHash).to.equal(hashOf(1, r));
    });
  });
});
