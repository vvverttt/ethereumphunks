import { expect } from 'chai';
import { ethers, network } from 'hardhat';

// MAINNET-FORK REHEARSAL of the V67 NFT upgrade to V3 (opt-in: RUN_FORK=1, MAINNET_RPC=<url>).
// Upgrades the LIVE UUPS proxy 0x67B8 at a pinned block (impersonating quantumphunks.eth) and
// proves existing tokens render byte-identically, transfers + lottery delivery still work, and
// transferCount starts at zero.
//   RUN_FORK=1 MAINNET_RPC=https://eth.drpc.org npx hardhat test test/QuantumPhunksV3.fork.ts

const NFT = '0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3';
const QP = '0x19d57A31b982d3d75c16358795A4D19c803e4A72';
const LOTTERY = '0x702862d4cb2E55452170814AAb9117cDE8287e61';
const TEAM = '0x988D066A0fad76a89DDc87bBF16e92E1187A477c';
const BLOCK = 26_539_796;
const V3 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV3.sol:CryptoPhunksV67V3';
const SAMPLE = [1, 2, 9, 12, 15, 5961, 7777, 10000];

const on = process.env.RUN_FORK === '1';
(on ? describe : describe.skip)('V67 NFT V3 upgrade (mainnet fork)', function () {
  this.timeout(600_000);
  let nft: any;

  before(async () => {
    await network.provider.request({
      method: 'hardhat_reset',
      params: [{ forking: { jsonRpcUrl: process.env.MAINNET_RPC || 'https://eth.drpc.org', blockNumber: BLOCK } }],
    });
    for (const a of [QP, LOTTERY, TEAM]) {
      await network.provider.request({ method: 'hardhat_impersonateAccount', params: [a] });
      await network.provider.send('hardhat_setBalance', [a, '0x56BC75E2D63100000']);
    }
    nft = await ethers.getContractAt(V3, NFT);
  });

  after(async () => { await network.provider.request({ method: 'hardhat_reset', params: [] }); });

  it('upgrade keeps every sampled tokenURI byte-identical and starts transferCount at 0', async () => {
    const before: Record<number, string> = {};
    for (const id of SAMPLE) before[id] = await nft.tokenURI(id);
    const ownerBefore = await nft.owner();
    const supplyBefore = await nft.totalSupply();

    const qp = await ethers.getSigner(QP);
    const lib = await (await ethers.getContractFactory('V67MetaCheck', qp)).deploy();
    await lib.waitForDeployment();
    const F3 = await ethers.getContractFactory(V3, { signer: qp, libraries: { V67MetaCheck: await lib.getAddress() } });
    const impl = await F3.deploy(); await impl.waitForDeployment();
    const size = ((await ethers.provider.getCode(await impl.getAddress())).length - 2) / 2;
    expect(size).to.be.lessThanOrEqual(24576);
    await (await nft.connect(qp).upgradeToAndCall(await impl.getAddress(), '0x')).wait();

    for (const id of SAMPLE) expect(await nft.tokenURI(id), `token ${id}`).to.equal(before[id]);
    expect(await nft.owner()).to.equal(ownerBefore);
    expect(await nft.totalSupply()).to.equal(supplyBefore);
    expect(await nft.upgradesFrozen()).to.equal(false);
    expect(await nft.metadataFrozen()).to.equal(false);
    for (const id of SAMPLE) expect(await nft.transferCount(id)).to.equal(0n);
  });

  it('transfers (through the ERC721-C validator) and lottery delivery still work, and are counted', async () => {
    const team = await ethers.getSigner(TEAM);
    const to = ethers.Wallet.createRandom().address;
    await (await nft.connect(team).transferFrom(TEAM, to, 9)).wait();
    expect(await nft.ownerOf(9)).to.equal(to);
    expect(await nft.transferCount(9)).to.equal(1n);

    const lot = await ethers.getSigner(LOTTERY);
    const prize = 1; // held by the lottery at this block
    expect(await nft.ownerOf(prize)).to.equal(LOTTERY);
    await (await nft.connect(lot).transferFromLottery(to, prize)).wait();
    expect(await nft.ownerOf(prize)).to.equal(to);
    expect(await nft.transferCount(prize)).to.equal(1n);
  });

  it('owner metadata edits now validated on the live proxy', async () => {
    const qp = await ethers.getSigner(QP);
    await expect(nft.connect(qp).setTraits(2, ['Type'], ['bad"value'])).to.be.reverted;
    await (await nft.connect(qp).setTraits(2, ['Type'], ['Alien'])).wait();
  });
});
