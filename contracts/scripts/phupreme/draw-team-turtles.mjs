// Draw the 670 team turtles: all female plain turtles (class 3, Type = Female), picked at random.
// Anyone can repeat the draw: the seed is the hash of a public mainnet block, and the shuffle is
// keccak256(seed, i)-driven Fisher-Yates over the candidate ids sorted ascending.
//
//   node scripts/phupreme/draw-team-turtles.mjs [--block N] [--rpc URL] [--count 670]
//
// Without --block it uses the latest block and prints it, so the draw can be re-run with --block later.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..', '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const COUNT = Number(arg('--count', '670'));
const rpc = new ethers.JsonRpcProvider(arg('--rpc', 'https://eth.drpc.org'), 1, { staticNetwork: true, batchMaxCount: 1 });

const classes = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'foundry-test', 'phupreme', 'data', 'classes.json'), 'utf8')).classes;
const rows = JSON.parse(fs.readFileSync(path.join(root, 'v67_dysto69', 'restore21', 'v67_rows.json'), 'utf8'));
const attrs = JSON.parse(fs.readFileSync(path.join(root, 'v67_dysto69', 'restore21', 'site', 'cryptophunksv67_attributes.json'), 'utf8'));

const candidates = (Array.isArray(rows) ? rows : Object.values(rows))
  .filter((r) => classes[r.tokenId] === 3 && (attrs[r.sha] || []).some((t) => t.k === 'Type' && t.v === 'Female'))
  .map((r) => r.tokenId)
  .sort((a, b) => a - b);
if (candidates.length < COUNT) throw new Error(`only ${candidates.length} candidates`);

const block = await rpc.getBlock(arg('--block') ? Number(arg('--block')) : 'latest');
const seed = block.hash;
const ids = [...candidates];
for (let i = ids.length - 1; i > 0; i--) {
  const r = BigInt(ethers.solidityPackedKeccak256(['bytes32', 'uint256'], [seed, i]));
  const j = Number(r % BigInt(i + 1));
  [ids[i], ids[j]] = [ids[j], ids[i]];
}
const team = ids.slice(0, COUNT).sort((a, b) => a - b);

const out = path.join(here, '..', '..', 'foundry-test', 'phupreme', 'data', 'team-turtles.json');
fs.writeFileSync(out, JSON.stringify({
  rule: 'female plain turtles (class 3, Type Female), keccak256(blockHash, i) Fisher-Yates over ids sorted ascending, first COUNT, sorted',
  block: block.number, blockHash: seed, candidates: candidates.length, count: team.length, ids: team,
}, null, 1));
console.log(`block ${block.number} ${seed}\n${candidates.length} candidates -> ${team.length} team turtles -> ${out}`);
