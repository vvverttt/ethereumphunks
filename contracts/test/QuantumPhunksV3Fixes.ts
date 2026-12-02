import { expect } from 'chai';
import { ethers, upgrades } from 'hardhat';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';

// NFT V3 audit fixes (Dec 2026):
//  1. metadata validation: traits/description can't break the tokenURI JSON; images can't break out
//     of the SVG href / flip-page <img src> (the flip page runs a <script>), and stay renderable.
//  2. transferCount(tokenId): lets QP market V4 bind a listing to the token's ownership epoch.
// Also checks the real V3 NFT + QP market V4 together: an old listing can't revive.

const V2 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV2.sol:CryptoPhunksV67V2';
const V3 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV3.sol:CryptoPhunksV67V3';
const IMG = (s: string) => 'data:image/png;base64,' + s;
const P = (o: any = {}) => ({
  label: 'Mutation', price: 0n, supply: 10n, startTime: 0, endTime: 0, walletCap: 0, pool: false,
  repeatable: false, eligAll: false, useList: false, allowlistRequired: false, traitKey: '', traitValue: '', ...o,
});

async function fixture() {
  const [owner, treasury, a, b, buyer] = await ethers.getSigners();
  const F2 = await ethers.getContractFactory(V2);
  const Lib = await ethers.getContractFactory('V67MetaCheck');
  const lib = await Lib.deploy(); await lib.waitForDeployment();
  const libs = { V67MetaCheck: await lib.getAddress() };
  const F3 = await ethers.getContractFactory(V3, { libraries: libs });
  const proxy: any = await upgrades.deployProxy(F2, ['CryptoPhunksV67', 'QPHUNK', treasury.address, owner.address], { kind: 'uups' });
  await proxy.waitForDeployment();
  for (const id of [1, 2, 3]) {
    await (await proxy.ownerMint(a.address, id)).wait();
    await (await proxy.setTokenImage(id, IMG('ORIG' + id))).wait();
  }
  const nft: any = await upgrades.upgradeProxy(await proxy.getAddress(), F3, { kind: 'uups', unsafeAllowLinkedLibraries: true });
  const Hub = await ethers.getContractFactory('V67MutationHub', { libraries: libs });
  const hub: any = await Hub.deploy(await nft.getAddress()); await hub.waitForDeployment();
  await (await nft.setMutationHub(await hub.getAddress())).wait();
  const lc = await ethers.getContractAt('V67MetaCheck', await lib.getAddress());
  return { nft, hub, lc, owner, treasury, a, b, buyer };
}

const json = async (nft: any, id: number) => {
  const uri: string = await nft.tokenURI(id);
  return JSON.parse(Buffer.from(uri.split(',')[1], 'base64').toString('utf8'));
};

describe('V67 NFT V3 audit fixes', () => {
  describe('metadata validation', () => {
    it('rejects trait text that would break the JSON or inject markup', async () => {
      const { nft, lc } = await loadFixture(fixture);
      for (const bad of ['a"b', 'a\\b', '<script>', 'x>y', 'line\nbreak', 'tab\t']) {
        await expect(nft.setTraits(1, ['Type'], [bad])).to.be.revertedWithCustomError(lc, 'BadMetadataText');
        await expect(nft.setTraits(1, [bad], ['ok'])).to.be.revertedWithCustomError(lc, 'BadMetadataText');
        await expect(nft.batchSetTraits([1], [['Type']], [[bad]])).to.be.revertedWithCustomError(lc, 'BadMetadataText');
        await expect(nft.setDescription(bad)).to.be.revertedWithCustomError(lc, 'BadMetadataText');
      }
    });

    it('accepts normal text, including unicode, and tokenURI is valid JSON', async () => {
      const { nft } = await loadFixture(fixture);
      await (await nft.setTraits(1, ['Type', 'Hat'], ['Zombie', 'Cap – Forward ✓'])).wait();
      await (await nft.setDescription("The Phunk's own words, 100% on-chain.")).wait();
      const j = await json(nft, 1);
      expect(j.attributes).to.deep.equal([{ trait_type: 'Type', value: 'Zombie' }, { trait_type: 'Hat', value: 'Cap – Forward ✓' }]);
    });

    it('rejects images that are not a base64 data:image URI or could close the attribute', async () => {
      const { nft, lc } = await loadFixture(fixture);
      for (const bad of ['https://evil.example/x.png', 'data:text/html;base64,PHNjcmlwdD4=', IMG('AAA"><script>alert(1)</script>'),
        IMG('AA AA'), 'data:image/svg+xml;utf8,<svg/onload=alert(1)>']) {
        await expect(nft.setTokenImage(1, bad)).to.be.revertedWithCustomError(lc, 'BadImageData');
        await expect(nft.setTokenImageBatch([1], [bad])).to.be.revertedWithCustomError(lc, 'BadImageData');
      }
      await (await nft.setTokenImage(1, IMG('iVBORw0KGgo='))).wait();
      expect(await nft.tokenImage(1)).to.equal(IMG('iVBORw0KGgo='));
    });

    it('caps the total image size (single set and chunked)', async () => {
      const { nft, lc } = await loadFixture(fixture);
      const max = Number(await nft.MAX_IMAGE_BYTES());
      await expect(nft.setTokenImage(1, IMG('A'.repeat(max)))).to.be.revertedWithCustomError(lc, 'BadImageData');
      await (await nft.clearTokenImage(2)).wait();
      await expect(nft.addTokenImageChunk(2, 'AAAA')).to.be.revertedWithCustomError(lc, 'BadImageData'); // first chunk needs the prefix
      await (await nft.addTokenImageChunk(2, IMG('A'.repeat(20000)))).wait();
      for (let i = 0; i < 4; i++) await (await nft.addTokenImageChunk(2, 'B'.repeat(20000))).wait();
      await expect(nft.addTokenImageChunk(2, 'C'.repeat(20000))).to.be.revertedWithCustomError(nft, 'BadImageData');
      expect((await nft.tokenImage(2)).length).to.equal(IMG('').length + 100000);
    });

    it('the mutation hub validates staged results before writing them', async () => {
      const { hub, lc } = await loadFixture(fixture);
      await (await hub.createOffer(P({ supply: 5n }))).wait();
      await expect(hub.stageToken(1, 1, ethers.ZeroAddress, [IMG('A"><script>')], ['Type'], ['Mutant']))
        .to.be.revertedWithCustomError(lc, 'BadImageData');
      await expect(hub.stageToken(1, 1, ethers.ZeroAddress, [IMG('AAAA')], ['Type'], ['Mu"tant']))
        .to.be.revertedWithCustomError(lc, 'BadMetadataText');
      await expect(hub.stageToken(1, 1, ethers.ZeroAddress, ['https://x'], ['Type'], ['Mutant']))
        .to.be.revertedWithCustomError(lc, 'BadImageData');
      await (await hub.stageToken(1, 1, ethers.ZeroAddress, [IMG('AAAA')], ['Type'], ['Mutant'])).wait();
    });
  });

  describe('transferCount', () => {
    it('counts transfers, not mints', async () => {
      const { nft, a, b } = await loadFixture(fixture);
      expect(await nft.transferCount(1)).to.equal(0n);
      await (await nft.connect(a).transferFrom(a.address, b.address, 1)).wait();
      await (await nft.connect(b).transferFrom(b.address, a.address, 1)).wait();
      expect(await nft.transferCount(1)).to.equal(2n);
      expect(await nft.transferCount(2)).to.equal(0n);
    });

    it('with QP market V4: an old listing cannot revive after a round trip', async () => {
      const { nft, owner, a, b, buyer } = await loadFixture(fixture);
      const M = await ethers.getContractFactory('contracts/QuantumPhunksMarketMultiV4.sol:QuantumPhunksMarketMultiV4');
      const m: any = await upgrades.deployProxy(M, [owner.address], { kind: 'uups', unsafeAllow: ['missing-initializer'] });
      await m.waitForDeployment();
      const mAddr = await m.getAddress();
      await (await nft.setApprovedOperator(mAddr, true)).wait();
      await (await m.setCollectionAllowed(await nft.getAddress(), true)).wait();
      await (await m.setTransferCountEnabled(await nft.getAddress(), true)).wait();
      await (await nft.connect(a).setApprovalForAll(mAddr, true)).wait();

      await (await m.connect(a).offerPhunkForSale(await nft.getAddress(), 3, ethers.parseEther('0.1'))).wait();
      expect(await m.isOfferLive(await nft.getAddress(), 3)).to.equal(true);
      await (await nft.connect(a).transferFrom(a.address, b.address, 3)).wait();
      await (await nft.connect(b).transferFrom(b.address, a.address, 3)).wait();
      expect(await m.isOfferLive(await nft.getAddress(), 3)).to.equal(false);
      await expect(m.connect(buyer).buyPhunk(await nft.getAddress(), 3, { value: ethers.parseEther('0.1') }))
        .to.be.revertedWithCustomError(m, 'OfferNotLive');
    });
  });
});
