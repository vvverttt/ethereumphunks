// Phupreme holder phases: snapshot who holds each matching number, build the Merkle root for
// PhilipLotteryV67Erc721Sale.setMatchConfig(phase, root), and write per-wallet proofs for the site.
//
//   node scripts/phupreme/build-holder-snapshot.mjs [--block N] [--rpc URL] [--etherphunks holders.json]
//
// Leaves: match = (holder, v67 id, phase); holder-stage membership = (holder, 0, 0). OZ StandardMerkleTree ['address','uint256','uint8'] - the exact leaf the
// contract checks: keccak256(bytes.concat(keccak256(abi.encode(holder, id, phase)))), sorted-pair hashing.
// Matching rule (same as the old twinSwap): holding #N in a collection matches v67 #N. v67 ids are 1..10,000.
// Re-run any time and send the new root with setMatchConfig - the old proofs stop working.
//
// Read-only: eth_call through Multicall3 at one pinned block, on a free RPC the site doesn't use.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };

const RPC = arg('--rpc', 'https://eth.drpc.org');
const OUT = path.join(here, '..', '..', 'foundry-test', 'phupreme', 'data', 'holder-snapshot.json');
const PROOFS = path.join(here, '..', '..', 'foundry-test', 'phupreme', 'data', 'holder-proofs.json');
const MAX_ID = 10_000;

// Phase order = the order holders get in (phase k opens collections 1..k). Reorder by changing the numbers;
// a phase with no address (or no file) is skipped and listed in the output as missing.
const PHASES = [
  { phase: 1, name: 'CryptoPhunks V2', kind: 'erc721', address: '0xf07468ead8cf26c752c676e43c814fee9c8cf402' },
  { phase: 2, name: 'Philip Intern',   kind: 'erc721', address: '0xa82f3a61f002f83eba7d184c50bb2a8b359ca1ce' },
  { phase: 3, name: 'V3 Phunks',       kind: 'erc721', address: '0xb7d405bee01c70a9577316c1b9c2505f146e8842' },
  // PepePhunks: left out for now. To add them later, uncomment with a free phase number (e.g. 8 = after CryptoPunks),
  // re-run this script and send the new root with setMatchConfig(<current or higher phase>, root). Pieces already sold stay sold.
  // { phase: 8, name: 'PepePhunks',   kind: 'erc721', address: '0xc00ffeb7cf191c3432ede000478901f99fd53633' },
  { phase: 4, name: 'Skelephunks',     kind: 'erc721', address: '0x7db8cd89308a295bb2d7f809b05db6389e9a6d88' },
  // Ethscriptions: not on an ERC-721, so the holder list comes from a file: [{ "id": 1, "owner": "0x..." }, ...]
  // made by fetch-etherphunks-holders.mjs (public api.ethscriptions.com, escrowed items credited to the depositor)
  { phase: 5, name: 'EtherPhunks',     kind: 'file',   file: arg('--etherphunks', path.join(here, '..', '..', 'foundry-test', 'phupreme', 'data', 'etherphunks-holders.json')) },
  // Punks: not ERC-721 (punkIndexToAddress). A punk sitting in a wrapper counts for the wrapped token's owner.
  { phase: 6, name: 'CryptoPunks V1',  kind: 'punks',  address: '0x6ba6f2207e343923ba692e5cae646fb0f566db8d',
    wrappers: ['0x282bdd42f4eb70e7a9d9f40c8fea0825b7f68c5d'] },                  // V1 Cryptopunks (Wrapped)
  { phase: 7, name: 'CryptoPunks',     kind: 'punks',  address: '0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb',
    wrappers: ['0xb7f7f6c52f2e2fdb1963eab30438024864c313f6',                     // Wrapped Cryptopunks
               '0x000000000000003607fce1ac9e043a86675c5c2f'] },                  // CryptoPunks 721
];

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mcAbi = ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'];
const ownerOf = new ethers.Interface(['function ownerOf(uint256) view returns (address)']);
const punkOwner = new ethers.Interface(['function punkIndexToAddress(uint256) view returns (address)']);

const provider = new ethers.JsonRpcProvider(RPC, 1, { batchMaxCount: 1, staticNetwork: true });
const mc = new ethers.Contract(MULTICALL3, mcAbi, provider);

const ALL_IDS = Array.from({ length: MAX_ID }, (_, i) => i + 1);

async function erc721Owners(address, blockTag, idList = ALL_IDS, iface = ownerOf, fn = 'ownerOf') {
  const owners = new Map();
  const CHUNK = 400;
  for (let k = 0; k < idList.length; k += CHUNK) {
    const ids = idList.slice(k, k + CHUNK); const start = ids[0];
    const calls = ids.map((id) => ({ target: address, allowFailure: true, callData: iface.encodeFunctionData(fn, [id]) }));
    let res;
    for (let tryN = 0; ; ++tryN) {
      try { res = await mc.aggregate3(calls, { blockTag }); break; }
      catch (e) { if (tryN >= 4) throw e; await new Promise((r) => setTimeout(r, 1500 * (tryN + 1))); }
    }
    res.forEach((r, i) => {
      if (!r.success || r.returnData.length < 66) return;           // not minted / burned
      const o = iface.decodeFunctionResult(fn, r.returnData)[0].toLowerCase();
      if (o !== ethers.ZeroAddress) owners.set(ids[i], o);
    });
    process.stdout.write(`\r  ${address.slice(0, 10)} ids ${start}-${start + ids.length - 1}: ${owners.size} held`);
  }
  process.stdout.write('\n');
  return owners;
}

// punks: raw owner from the punk contract; if a wrapper holds it, the wrapped token's owner
async function punkOwners(p, blockTag) {
  const owners = await erc721Owners(p.address, blockTag, ALL_IDS, punkOwner, 'punkIndexToAddress');
  for (const w of p.wrappers) {
    const wrapped = [...owners].filter(([, o]) => o === w).map(([id]) => id);
    if (!wrapped.length) continue;
    const real = await erc721Owners(w, blockTag, wrapped);
    for (const id of wrapped) { if (real.has(id)) owners.set(id, real.get(id)); else owners.delete(id); }
    console.log(`    ${wrapped.length} held by wrapper ${w.slice(0, 10)}, credited to the wrapped token's owner`);
  }
  return owners;
}

function fileOwners(file) {
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  const owners = new Map();
  for (const r of rows) {
    const id = Number(r.id), o = String(r.owner).toLowerCase();
    if (!Number.isInteger(id) || id < 1 || id > MAX_ID || !ethers.isAddress(o) || o === ethers.ZeroAddress) continue;
    owners.set(id, o);
  }
  return owners;
}

// the contract's own check, in JS: sorted pairs, keccak256(abi.encode(a, b))
const coder = ethers.AbiCoder.defaultAbiCoder();
function contractVerify(proof, leaf, root) {
  let h = leaf;
  for (const x of proof) h = BigInt(h) < BigInt(x) ? ethers.keccak256(coder.encode(['bytes32', 'bytes32'], [h, x])) : ethers.keccak256(coder.encode(['bytes32', 'bytes32'], [x, h]));
  return h === root;
}

const blockTag = Number(arg('--block', 0)) || (await provider.getBlockNumber());
console.log(`snapshot at block ${blockTag} via ${RPC}`);

const values = [];
const summary = [];
for (const p of PHASES) {
  let owners = null;
  if (p.kind === 'erc721' && p.address) owners = await erc721Owners(p.address, blockTag);
  if (p.kind === 'file' && p.file) owners = fileOwners(p.file);
  if (p.kind === 'punks') owners = await punkOwners(p, blockTag);
  if (!owners) { summary.push({ phase: p.phase, name: p.name, missing: true }); console.log(`  phase ${p.phase} ${p.name}: MISSING (no address/file)`); continue; }
  for (const [id, o] of owners) values.push([o, String(id), String(p.phase)]);
  summary.push({ phase: p.phase, name: p.name, source: p.address || p.file, matches: owners.size, wallets: new Set(owners.values()).size });
  console.log(`  phase ${p.phase} ${p.name}: ${owners.size} numbers, ${new Set(owners.values()).size} wallets`);
}
if (!values.length) throw new Error('nothing to snapshot');
// holder stage (matchPhase 255): one membership leaf per wallet holding anything above = (holder, 0, 0)
const members = [...new Set(values.map((v) => v[0]))];
for (const w of members) values.push([w, '0', '0']);
console.log(`  holder stage: ${members.length} wallets hold at least one piece`);

const tree = StandardMerkleTree.of(values, ['address', 'uint256', 'uint8']);
const byWallet = {};
let checked = 0;
for (const [i, v] of tree.entries()) {
  const proof = tree.getProof(i);
  const leaf = tree.leafHash(v);
  if (!contractVerify(proof, leaf, tree.root)) throw new Error(`proof ${i} fails the contract's check`);
  checked++;
  const w = (byWallet[v[0]] ||= { member: null, matches: [] });
  if (v[1] === '0') w.member = proof; else w.matches.push({ id: Number(v[1]), phase: Number(v[2]), proof });
}

fs.writeFileSync(OUT, JSON.stringify({ block: blockTag, root: tree.root, leaves: values.length, phases: summary, tree: tree.dump() }, null, 1));
fs.writeFileSync(PROOFS, JSON.stringify({ block: blockTag, root: tree.root, wallets: byWallet }));
console.log(`root ${tree.root}\n${values.length} leaves, ${Object.keys(byWallet).length} wallets, all ${checked} proofs pass the contract's check`);
console.log(`wrote ${OUT}\n      ${PROOFS}`);
