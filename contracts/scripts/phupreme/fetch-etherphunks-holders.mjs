// EtherPhunks (ethscriptions) holder list for the Phupreme holder snapshot.
//
//   node scripts/phupreme/fetch-etherphunks-holders.mjs <collection.json> [out.json]
//
// <collection.json> = the Ethereum Phunks collection file (collection_items: { id: ethscription tx hash, index }).
// Owners come from the PUBLIC api.ethscriptions.com (not an RPC, not anything the site uses), 25 per call.
// An EtherPhunk sitting in a known escrow/market contract counts for the wallet that put it there
// (previous_owner). Output: [{ id, owner }] where id = the EtherPhunk number (= the v67 number it matches).

import fs from 'node:fs';

const [, , inFile, outFile = 'foundry-test/phupreme/data/etherphunks-holders.json'] = process.argv;
if (!inFile) { console.error('usage: fetch-etherphunks-holders.mjs <collection.json> [out.json]'); process.exit(1); }

// escrows: the item is held for its depositor, so credit previous_owner
const ESCROWS = new Set([
  '0xd3418772623be1a3cc6b6d45cb46420cedd9154a', // original EtherPhunks market
  '0xa48a43186612b179c0bc68ea34b4932549a70bfa', // our eths market (V3_x)
  '0xc33f8610941be56fb0d84e25894c0d928cc97dde', // Ordex escrow
  '0x57b8792c775d34aa96092400983c3e112fcbc296', // proxy (impl 0xb3fe…3896) holding EtherPhunks for many depositors
]);

const items = JSON.parse(fs.readFileSync(inFile, 'utf8')).collection_items;
const byHash = new Map(items.map((x) => [x.id.toLowerCase(), Number(x.index)]));
const hashes = [...byHash.keys()];
const out = [];
const escrowed = {};
const B = 25;

for (let i = 0; i < hashes.length; i += B) {
  const batch = hashes.slice(i, i + B);
  const url = 'https://api.ethscriptions.com/v2/ethscriptions?' + batch.map((h) => 'transaction_hash[]=' + h).join('&');
  let res;
  for (let t = 0; ; ++t) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      res = (await r.json()).result;
      if (res.length !== batch.length) throw new Error(`got ${res.length}/${batch.length}`);
      break;
    } catch (e) {
      if (t >= 5) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (t + 1)));
    }
  }
  for (const e of res) {
    const id = byHash.get(e.transaction_hash.toLowerCase());
    let owner = (e.current_owner || '').toLowerCase();
    if (ESCROWS.has(owner)) { escrowed[owner] = (escrowed[owner] || 0) + 1; owner = (e.previous_owner || '').toLowerCase(); }
    out.push({ id, owner });
  }
  process.stdout.write(`\r  ${Math.min(i + B, hashes.length)}/${hashes.length}`);
  await new Promise((r) => setTimeout(r, 150));
}
process.stdout.write('\n');

out.sort((a, b) => a.id - b.id);
fs.writeFileSync(outFile, JSON.stringify(out));
const counts = {};
for (const r of out) counts[r.owner] = (counts[r.owner] || 0) + 1;
const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log(`${out.length} EtherPhunks, ${Object.keys(counts).length} wallets; escrowed (credited to depositor):`, escrowed);
console.log('largest holders (check none is another escrow/contract):');
for (const [o, n] of top) console.log('  ', o, n);
console.log('wrote', outFile);
