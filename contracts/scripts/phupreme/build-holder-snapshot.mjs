// Phupreme holder phases: snapshot who holds each matching number, build the Merkle root for
// PhilipLotteryV67Erc721Sale.setMatchConfig(phase, root), and write per-wallet proofs for the site.
//
//   node scripts/phupreme/build-holder-snapshot.mjs [--block N] [--rpc URL] [--etherphunks holders.json]
//
// Leaf = (holder, v67 id, phase), OZ StandardMerkleTree ['address','uint256','uint8'] - the exact leaf the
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
  { phase: 4, name: 'PepePhunks',      kind: 'erc721', address: '0xc00ffeb7cf191c3432ede000478901f99fd53633' },
  { phase: 5, name: 'Skelephunks',     kind: 'erc721', address: '0x7db8cd89308a295bb2d7f809b05db6389e9a6d88' },
  // Ethscriptions: not on an ERC-721, so the holder list comes from a file: [{ "id": 1, "owner": "0x..." }, ...]
  // made by fetch-etherphunks-holders.mjs (public api.ethscriptions.com, escrowed items credited to the depositor)
  { phase: 6, name: 'EtherPhunks',     kind: 'file',   file: arg('--etherphunks', path.join(here, '..', '..', 'foundry-test', 'phupreme', 'data', 'etherphunks-holders.json')) },
];

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mcAbi = ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'];
const ownerOf = new ethers.Interface(['function ownerOf(uint256) view returns (address)']);

const provider = new ethers.JsonRpcProvider(RPC, 1, { batchMaxCount: 1, staticNetwork: true });
const mc = new ethers.Contract(MULTICALL3, mcAbi, provider);

async function erc721Owners(address, blockTag) {
  const owners = new Map();
  const CHUNK = 400;
  for (let start = 1; start <= MAX_ID; start += CHUNK) {
    const ids = [];
    for (let id = start; id < start + CHUNK && id <= MAX_ID; ++id) ids.push(id);
    const calls = ids.map((id) => ({ target: address, allowFailure: true, callData: ownerOf.encodeFunctionData('ownerOf', [id]) }));
    let res;
    for (let tryN = 0; ; ++tryN) {
      try { res = await mc.aggregate3(calls, { blockTag }); break; }
      catch (e) { if (tryN >= 4) throw e; await new Promise((r) => setTimeout(r, 1500 * (tryN + 1))); }
    }
    res.forEach((r, i) => {
      if (!r.success || r.returnData.length < 66) return;           // not minted / burned
      const o = ownerOf.decodeFunctionResult('ownerOf', r.returnData)[0].toLowerCase();
      if (o !== ethers.ZeroAddress) owners.set(ids[i], o);
    });
    process.stdout.write(`\r  ${address.slice(0, 10)} ids ${start}-${start + ids.length - 1}: ${owners.size} held`);
  }
  process.stdout.write('\n');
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
  if (!owners) { summary.push({ phase: p.phase, name: p.name, missing: true }); console.log(`  phase ${p.phase} ${p.name}: MISSING (no address/file)`); continue; }
  for (const [id, o] of owners) values.push([o, String(id), String(p.phase)]);
  summary.push({ phase: p.phase, name: p.name, source: p.address || p.file, matches: owners.size, wallets: new Set(owners.values()).size });
  console.log(`  phase ${p.phase} ${p.name}: ${owners.size} numbers, ${new Set(owners.values()).size} wallets`);
}
if (!values.length) throw new Error('nothing to snapshot');

const tree = StandardMerkleTree.of(values, ['address', 'uint256', 'uint8']);
const byWallet = {};
let checked = 0;
for (const [i, v] of tree.entries()) {
  const proof = tree.getProof(i);
  const leaf = tree.leafHash(v);
  if (!contractVerify(proof, leaf, tree.root)) throw new Error(`proof ${i} fails the contract's check`);
  checked++;
  (byWallet[v[0]] ||= []).push({ id: Number(v[1]), phase: Number(v[2]), proof });
}

fs.writeFileSync(OUT, JSON.stringify({ block: blockTag, root: tree.root, leaves: values.length, phases: summary, tree: tree.dump() }, null, 1));
fs.writeFileSync(PROOFS, JSON.stringify({ block: blockTag, root: tree.root, wallets: byWallet }));
console.log(`root ${tree.root}\n${values.length} leaves, ${Object.keys(byWallet).length} wallets, all ${checked} proofs pass the contract's check`);
console.log(`wrote ${OUT}\n      ${PROOFS}`);
