/**
 * Real gas for the hash-commit path of V67MutationHub (local hardhat only): commitSlots per slot and the holder's
 * claimMutationWithData tx (writes the art + applies in one tx). Same real samples as measure-mutation-cost.ts.
 *
 * Run: npx hardhat run scripts/measure-mutation-commit.ts
 */
import { ethers, upgrades } from 'hardhat';
import * as fs from 'fs';
import * as path from 'path';

const V2 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV2.sol:CryptoPhunksV67V2';
const V3 = 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV3.sol:CryptoPhunksV67V3';
const ABI = ethers.AbiCoder.defaultAbiCoder();
const ROOT = path.join(__dirname, '..', '..');
const GWEIS = [0.05, 0.1];
const ETH_USD = 2125;

type S = { kind: 'plain' | 'turtle' | 'gif'; img: string; keys: string[]; vals: string[] };
const chunkStr = (s: string, n = 24000) => { const o: string[] = []; for (let i = 0; i < s.length; i += n) o.push(s.slice(i, i + n)); return o; };
const chunk = <T,>(a: T[], n: number) => { const o: T[][] = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const loadJson = (p: string) => { const t = fs.readFileSync(p, 'utf8'); return JSON.parse(t.slice(t.indexOf('{'))); };
const avg = (a: bigint[]) => (a.length ? a.reduce((x, y) => x + y, 0n) / BigInt(a.length) : 0n);
const hashOf = (offerId: number, s: { chunks: string[]; keys: string[]; vals: string[] }) =>
  ethers.keccak256(ABI.encode(['uint256', 'string[]', 'string[]', 'string[]'], [offerId, s.chunks, s.keys, s.vals]));
const P = (o: any = {}) => ({
  label: 'Mutation', price: 1n, supply: 100n, startTime: 0, endTime: 0, walletCap: 0, pool: false,
  repeatable: false, eligAll: true, useList: false, allowlistRequired: false, traitKey: '', traitValue: '', ...o,
});
const res = (s: S) => ({ chunks: chunkStr(s.img), keys: s.keys, vals: s.vals });

async function main() {
  const [owner, editor, treasury, holder] = await ethers.getSigners();
  const dataURIs: Record<string, string> = loadJson(path.join(ROOT, 'v67_new1066', 'dataURIs-1054.json'));
  const traits: Record<string, { keys: string[]; vals: string[] }> = loadJson(path.join(ROOT, 'v67_new1066', 'setTraits-1054.json'));
  const turtles: Record<string, { keys: string[]; vals: string[] }> = JSON.parse(fs.readFileSync(path.join(ROOT, 'turtle_editor', 'data', 'turtles.json'), 'utf8')).tokens;
  const ids = Object.keys(dataURIs).filter((i) => traits[i]).sort((a, b) => Number(a) - Number(b));
  const plain: S[] = ids.slice(0, 30).map((i) => ({ kind: 'plain', img: dataURIs[i], ...traits[i] }));
  const turt: S[] = Object.keys(turtles).slice(0, 10).map((t, k) => ({ kind: 'turtle', img: dataURIs[ids[30 + k]], keys: turtles[t].keys, vals: turtles[t].vals }));
  const gifDir = path.join(ROOT, 'images_by_collection', 'cryptophunksv67_live');
  const gifs: S[] = fs.readdirSync(gifDir).filter((f) => f.endsWith('.gif')).slice(0, 3)
    .map((f, k) => ({ kind: 'gif', img: 'data:image/gif;base64,' + fs.readFileSync(path.join(gifDir, f)).toString('base64'), ...traits[ids[40 + k]] }));
  const samples: S[] = [...plain, ...turt, ...gifs];
  const N = samples.length;
  console.log(`samples: plain=${plain.length} turtle=${turt.length} gif=${gifs.length}`);

  const F2 = await ethers.getContractFactory(V2);
  const F3 = await ethers.getContractFactory(V3);
  const proxy: any = await upgrades.deployProxy(F2, ['CryptoPhunksV67', 'QPHUNK', treasury.address, owner.address], { kind: 'uups' });
  await proxy.waitForDeployment();
  const nft: any = await upgrades.upgradeProxy(await proxy.getAddress(), F3, { kind: 'uups' });
  const Hub = await ethers.getContractFactory('V67MutationHub');
  const hub: any = await Hub.deploy(await nft.getAddress());
  await hub.waitForDeployment();
  await (await nft.setMutationHub(await hub.getAddress())).wait();
  await (await nft.setMetadataEditor(editor.address)).wait();
  const hubE: any = hub.connect(editor);
  const hubH: any = hub.connect(holder);

  const G1 = Array.from({ length: N }, (_, i) => 1 + i);     // token-bound commit offer
  const G2 = Array.from({ length: N }, (_, i) => 101 + i);   // pool commit offer
  const all = [...G1, ...G2];
  for (const id of all) await (await nft.ownerMint(holder.address, id)).wait();
  const orig = (id: number) => plain[(id * 7) % plain.length];
  for (const b of chunk(all, 3)) {
    await (await nft.setTokenImageBatch(b, b.map((id) => orig(id).img), { gasLimit: 12_000_000 })).wait();
    await (await nft.batchSetTraits(b, b.map((id) => orig(id).keys), b.map((id) => orig(id).vals), { gasLimit: 12_000_000 })).wait();
  }

  await (await hubE.createOffer(P({ label: 'bound', pool: false, supply: BigInt(N) }))).wait(); // offer 1
  await (await hubE.createOffer(P({ label: 'pool', pool: true, supply: BigInt(N) }))).wait();   // offer 2

  const kinds: [string, number, number][] = [['plain', 0, plain.length], ['turtle', plain.length, plain.length + turt.length], ['gif', plain.length + turt.length, N]];
  const byKind = (arr: bigint[]) => `plain ${avg(arr.slice(0, plain.length))} | turtle ${avg(arr.slice(plain.length, plain.length + turt.length))} | gif ${avg(arr.slice(plain.length + turt.length))} | blended ${avg(arr)}`;

  // ---------- commit gas per slot
  const commitPer = async (offerId: number, toks: number[] | null) => {
    const per: bigint[] = [];
    for (const b of chunk(samples.map((s, i) => i), 20)) {
      const hashes = b.map((i) => hashOf(offerId, res(samples[i])));
      const r = await (await hubE.commitSlots(offerId, toks ? b.map((i) => toks[i]) : [], hashes, { gasLimit: 12_000_000 })).wait();
      for (const _ of b) per.push(r!.gasUsed / BigInt(b.length));
    }
    return per;
  };
  const cBound = await commitPer(1, G1);
  const cPool = await commitPer(2, null);
  console.log('\n--- commitSlots gas per slot (batch of 20, hash only) ---');
  console.log('token-bound:', avg(cBound).toString(), '| pool:', avg(cPool).toString());

  // ---------- claimMutationWithData (holder pays: write art + apply in one tx)
  const claim = async (offerId: number, toks: number[]) => {
    const per: bigint[] = []; let pending = 0;
    for (let i = 0; i < N; i++) {
      const r = res(samples[i]);
      const est: bigint = await hubH.claimMutationWithData.estimateGas(offerId, toks[i], r.chunks, r.keys, r.vals, { value: 1n });
      const tx = await hubH.claimMutationWithData(offerId, toks[i], r.chunks, r.keys, r.vals, { value: 1n, gasLimit: est * 2n > 14_000_000n ? 14_000_000n : est * 2n });
      const rc = await tx.wait();
      per.push(rc!.gasUsed);
      if ((await hub.tokenMutation(toks[i])).pending) pending++;
    }
    if (pending) console.log(`  !! ${pending} of ${N} claims left pending (apply did not fit APPLY_GAS)`);
    return per;
  };
  console.log('\n--- claimMutationWithData gas (holder pays: write + apply, one tx) ---');
  const wBound = await claim(1, G1);
  console.log('token-bound:', byKind(wBound));
  const wPool = await claim(2, G2);
  console.log('pool       :', byKind(wPool));
  console.log('applied image matches supplied data:', (await nft.tokenImage(G1[0])) === samples[0].img ? 'PASS' : 'FAIL');
  console.log('last gif token image matches:', (await nft.tokenImage(G1[N - 1])) === samples[N - 1].img ? 'PASS' : 'FAIL');

  // ---------- cost model
  const C = avg(cBound), W = avg(wBound.slice(0, plain.length));
  console.log('\n================ COST MODEL (plain token) ================');
  console.log('commit gas/slot', C.toString(), '| holder claimWithData gas (plain)', W.toString());
  for (const g of GWEIS) {
    const e = (x: bigint) => Number(x) * g * 1e-9;
    console.log(`@${g} gwei: commit 100 = ${e(C * 100n).toFixed(5)} ETH ($${(e(C * 100n) * ETH_USD).toFixed(1)}) | commit 1000 = ${e(C * 1000n).toFixed(4)} ETH ($${(e(C * 1000n) * ETH_USD).toFixed(0)})`);
    console.log(`         holder tx ${e(W).toFixed(6)} ETH ($${(e(W) * ETH_USD).toFixed(3)}) => minimum price to cover your commit cost = ${e(C).toFixed(6)} ETH ($${(e(C) * ETH_USD).toFixed(3)})`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
