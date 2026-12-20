// Builds the Phupreme sale price classes for all 10,000 v67 ids (4 bits per id, 64 ids per word).
//   1 = regular non-turtle (0.00367)   2 = Dysto non-turtle (0.0067)
//   3 = plain turtle (0.0167 / 0.0267 / 0.0367 tiers)   4 = 1/1 turtle (0.067)
// Source: post-restore21 rows + attributes (21 restored ids use plan.json's new values).
// ids are 1..10,000 (classes[0] unused).
// Usage: node contracts/scripts/phupreme/build-classes.mjs  -> contracts/foundry-test/phupreme/data/classes.json
import fs from 'fs';
const R = 'v67_dysto69/restore21/';
const rows = JSON.parse(fs.readFileSync(R + 'v67_rows.json'));
const attrs = JSON.parse(fs.readFileSync(R + 'site/cryptophunksv67_attributes.json'));
const plan = JSON.parse(fs.readFileSync(R + 'site/plan.json'));
const byId = new Map();
for (const r of (Array.isArray(rows) ? rows : Object.values(rows))) {
  const at = attrs[r.sha];
  if (!at) continue; // the 21 restored ids: filled from plan.json below
  byId.set(+r.tokenId, at); // keys can repeat (e.g. Animal Turtle + Animal Bunny): keep every pair
}
for (const p of plan) byId.set(+p.tokenId, Object.entries(p.values).map(([k, v]) => ({ k, v })));
if (byId.size !== 10000) throw new Error('expected 10,000 ids, got ' + byId.size);
const cls = new Array(10001).fill(0), counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
for (let id = 1; id <= 10000; id++) {
  const v = byId.get(id);
  if (!v) throw new Error('missing #' + id);
  const has = (k, val) => v.some((x) => x.k === k && x.v === val);
  const turtle = has('Animal', 'Turtle'), one = has('Special', 'One of One'), dysto = has('Special', 'DystoPhunk');
  // Phokemon: regular + Dysto mixed in ONE tiered class (2026-12-20); class 2 left unused. Turtles: 3 plain, 4 one-of-one.
  void dysto;
  const c = turtle ? (one ? 4 : 3) : 1;
  cls[id] = c; counts[c]++;
}
// cross-check against the split's turtle list
const split = JSON.parse(fs.readFileSync('phupreme_split/data.json'));
const T = new Set(split.turtles);
for (let id = 1; id <= 10000; id++) if ((cls[id] >= 3) !== T.has(id)) throw new Error('turtle mismatch #' + id);
const words = [];
for (let w = 0; w <= (10000 >> 6); w++) {
  let x = 0n;
  for (let k = 0; k < 64; k++) { const id = w * 64 + k; if (id >= 1 && id <= 10000) x |= BigInt(cls[id]) << BigInt(4 * k); }
  words.push(x.toString());
}
fs.writeFileSync('contracts/foundry-test/phupreme/data/classes.json', JSON.stringify({ counts, words, classes: cls }));
console.log('counts', counts, 'words', words.length);
