/**
 * Put back the 21 non-turtle phunks the dysto69 overwrite displaced, writing them over 21 turtles the
 * user picked (v67_dysto69/restore21/picks.json), so v67 returns to 4,267 turtles.
 * Images + traits only (no mint, no transfer: owners do not change). Owner setters, sent by quantumphunks.eth.
 *   node scripts/build-v67-restore21.js            -> backup + payload + paste files + site files (reads mainnet, free RPC)
 *   node scripts/build-v67-restore21.js <forkRpc>  -> also rehearses every tx on a fork and reads back
 * The restored art/traits are byte-for-byte what was on-chain before dysto69 (v67_dysto69/backup/), Attribute Count included.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { ethers } = require('ethers');
const ROOT = path.join(__dirname, '..', '..', 'v67_dysto69'), OUT = path.join(ROOT, 'restore21');
const V67 = '0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3', QP = '0x19d57A31b982d3d75c16358795A4D19c803e4A72';
const SLUG = 'cryptophunksv67', U = 'https://kfnprbhoodmgfhqojmqp.supabase.co', PUB = 'sb_publishable_c-JzxJH0a6_ex9vDW3ItFg_-G3jkuHe';
const CAP = 16_777_216n;
const ABI = ['function setTokenImageBatch(uint256[] t, string[] v)', 'function batchSetTraits(uint256[] t, string[][] keys, string[][] vals)',
  'function tokenURI(uint256) view returns (string)', 'function ownerOf(uint256) view returns (address)', 'function owner() view returns (address)'];
const iface = new ethers.Interface(ABI);
const rd = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const sha256 = (x) => crypto.createHash('sha256').update(x).digest('hex');
const meta = (uri) => JSON.parse(Buffer.from(uri.slice(uri.indexOf('base64,') + 7), 'base64').toString());
const pngOf = (svgUri) => { const m = Buffer.from(svgUri.split('base64,')[1], 'base64').toString().match(/href="(data:image\/png;base64,[^"]+)"/); return m && m[1]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retry = async (f) => { for (let k = 0; ; k++) { try { return await f(); } catch (e) { if (k > 5) throw e; await sleep(1500); } } };
const get = async (url) => retry(async () => { const r = await fetch(url, { headers: { apikey: PUB, Authorization: `Bearer ${PUB}` }, cache: 'no-store' }); if (!r.ok) throw new Error(r.status + ' ' + url); return r.json(); });
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
const animal = (t) => { const i = t.keys.indexOf('Animal'); return i < 0 ? '' : t.vals[i]; };

(async () => {
  const picks = rd(path.join(OUT, 'picks.json'));
  const oldU = rd(path.join(ROOT, 'backup', 'dataURIs.json')), oldT = rd(path.join(ROOT, 'backup', 'setTraits.json'));
  const dysto = rd(path.join(ROOT, 'setTraits.json'));
  const plan = rd(path.join(ROOT, 'site', 'plan.json'));
  // checks on the picks themselves
  if (picks.length !== 21) throw new Error('expected 21 picks');
  const targets = picks.map((p) => p.intoTurtle), sources = picks.map((p) => p.displacedFrom);
  if (new Set(targets).size !== 21 || new Set(sources).size !== 21) throw new Error('duplicate in picks');
  for (const p of picks) {
    if (dysto[p.intoTurtle]) throw new Error('target is a dysto69 slot: ' + p.intoTurtle);
    if (!dysto[p.displacedFrom] || animal(oldT[p.displacedFrom]) === 'Turtle' || animal(dysto[p.displacedFrom]) !== 'Turtle') throw new Error('not a displaced non-turtle: ' + p.displacedFrom);
    // restored art must be exactly what the site showed before dysto69
    if (sha256(oldU[p.displacedFrom]) !== plan.find((x) => x.tokenId === p.displacedFrom).oldSha) throw new Error('backup art != pre-dysto site sha for ' + p.displacedFrom);
    if (oldT[p.displacedFrom].keys.at(-1) !== 'Attribute Count') throw new Error('backup traits lack Attribute Count: ' + p.displacedFrom);
  }
  const ids = [...targets].sort((a, b) => a - b);
  const src = Object.fromEntries(picks.map((p) => [p.intoTurtle, p.displacedFrom]));
  const uris = Object.fromEntries(ids.map((id) => [id, oldU[src[id]]]));
  const traits = Object.fromEntries(ids.map((id) => [id, oldT[src[id]]]));

  // backup of the 21 turtles as they are on-chain now (restorable with the same two setters)
  const main = new ethers.JsonRpcProvider('https://eth.drpc.org', 1, { staticNetwork: true, batchMaxCount: 1 });
  const live = new ethers.Contract(V67, ABI, main);
  if ((await retry(() => live.owner())) !== QP) throw new Error('v67 owner is not quantumphunks.eth');
  const bUris = {}, bTraits = {}, owners = {};
  for (const id of ids) {
    const j = meta(await retry(() => live.tokenURI(id)));
    bUris[id] = pngOf(j.image);
    bTraits[id] = { keys: j.attributes.map((a) => a.trait_type), vals: j.attributes.map((a) => String(a.value)) };
    owners[id] = await retry(() => live.ownerOf(id));
    if (!bUris[id]) throw new Error('could not extract current png for ' + id);
    if (animal(bTraits[id]) !== 'Turtle') throw new Error(`#${id} is not a turtle on-chain`);
  }
  fs.mkdirSync(path.join(OUT, 'backup'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'backup', 'dataURIs.json'), JSON.stringify(bUris, null, 2));
  fs.writeFileSync(path.join(OUT, 'backup', 'setTraits.json'), JSON.stringify(bTraits, null, 2));
  fs.writeFileSync(path.join(OUT, 'backup', 'owners.json'), JSON.stringify(owners, null, 2));
  fs.writeFileSync(path.join(OUT, 'dataURIs.json'), JSON.stringify(uris, null, 2));
  fs.writeFileSync(path.join(OUT, 'setTraits.json'), JSON.stringify(traits, null, 2));

  const imgBatches = [ids.slice(0, 11), ids.slice(11)];
  const steps = [
    ...imgBatches.map((b, i) => ({ n: `1.${i + 1}`, label: `v67: setTokenImageBatch (${i + 1}/2, ${b.length} images)`, fn: 'setTokenImageBatch', ids: b,
      data: iface.encodeFunctionData('setTokenImageBatch', [b, b.map((t) => uris[t])]),
      boxes: [JSON.stringify(b), JSON.stringify(b.map((t) => uris[t]))] })),
    { n: '2', label: `v67: batchSetTraits (${ids.length} tokens)`, fn: 'batchSetTraits', ids,
      data: iface.encodeFunctionData('batchSetTraits', [ids, ids.map((t) => traits[t].keys), ids.map((t) => traits[t].vals)]),
      boxes: [JSON.stringify(ids), JSON.stringify(ids.map((t) => traits[t].keys)), JSON.stringify(ids.map((t) => traits[t].vals))] },
  ];

  const fork = process.argv[2];
  if (fork) {
    const fp = new ethers.JsonRpcProvider(fork, undefined, { batchMaxCount: 1 });
    await fp.send('hardhat_impersonateAccount', [QP]);
    await fp.send('hardhat_setBalance', [QP, '0x56BC75E2D63100000']);
    const signer = new ethers.JsonRpcSigner(fp, QP);
    const fc = new ethers.Contract(V67, ABI, fp);
    let total = 0n;
    for (const s of steps) {
      const r = await (await signer.sendTransaction({ to: V67, data: s.data, gasLimit: CAP })).wait();
      if (r.status !== 1) throw new Error('reverted ' + s.n);
      const lim = (r.gasUsed * 125n) / 100n;
      s.gasUsed = Number(r.gasUsed); s.gasLimit = Number(lim > CAP ? CAP : lim); total += r.gasUsed;
      console.log(`  ${s.n}  ${s.label}  gas ${r.gasUsed}`);
    }
    let bad = 0, moved = 0;
    for (const id of ids) {
      const j = meta(await fc.tokenURI(id));
      const k = j.attributes.map((a) => a.trait_type), v = j.attributes.map((a) => String(a.value));
      if (pngOf(j.image) !== uris[id] || JSON.stringify(k) !== JSON.stringify(traits[id].keys)
        || JSON.stringify(v) !== JSON.stringify(traits[id].vals) || j.name !== `QuantumPhunk #${id}`) { bad++; console.log('  MISMATCH', id); }
      if ((await fc.ownerOf(id)) !== owners[id]) moved++;
    }
    console.log(`fork: read-back mismatches ${bad}/${ids.length}, owners changed ${moved}, total gas ${total}`);
    for (const g of [0.05, 0.1, 0.2]) console.log(`  @${g} gwei: ${ethers.formatEther(total * ethers.parseUnits(String(g), 'gwei'))} ETH`);
    if (bad || moved) throw new Error('fork rehearsal failed');
  }

  fs.mkdirSync(path.join(OUT, 'paste'), { recursive: true });
  let md = `# v67: put the 21 displaced phunks back, over 21 turtles you picked (turtles 4,288 -> 4,267)\n\n`
    + `Send the three transactions from quantumphunks.eth. Etherscan -> ${V67} -> Write as Proxy -> the function. Images first, then traits.\n`
    + `Owners do not change. Backup of the 21 turtles as they are now: v67_dysto69/restore21/backup/.\n\n`
    + `| turtle slot | gets the phunk that was at |\n|---|---|\n` + ids.map((id) => `| #${id} | #${src[id]} (${animal(traits[id])}) |`).join('\n') + '\n\n';
  for (const s of steps) {
    md += `## Step ${s.n}: ${s.label}\n\nfunction: \`${s.fn}\`  \nids: ${s.ids.join(', ')}  \n${s.gasLimit ? `gas limit: ${s.gasLimit}  \nused on the fork: ${s.gasUsed}\n` : ''}\n`;
    const names = s.fn === 'setTokenImageBatch' ? ['t (uint256[])', 'v (string[])'] : ['t (uint256[])', 'keys (string[][])', 'vals (string[][])'];
    fs.writeFileSync(path.join(OUT, 'paste', `step_${s.n}.txt`), s.boxes.map((b, i) => `box ${i + 1}, ${names[i]}:\n${b}\n`).join('\n'));
    fs.writeFileSync(path.join(OUT, 'paste', `step_${s.n}.data.txt`), `to: ${V67}\ndata:\n${s.data}\n`);
  }
  md += `## Step 3: site (after both txs confirm)\n\n1. Upload the 21 files in \`v67_dysto69/restore21/site/images/\` to the Supabase \`static\` bucket under \`images/\` (most already exist: they are the pre-dysto images).\n`
    + `2. Upload \`v67_dysto69/restore21/site/${SLUG}_attributes.json\` to the \`data\` bucket, replacing the file.\n`
    + `3. Run \`v67_dysto69/restore21/site/update.sql\` in the Supabase SQL editor; it should report 21 and 21.\n`;
  fs.writeFileSync(path.join(OUT, 'STEPS.md'), md);
  fs.writeFileSync(path.join(OUT, 'steps.json'), JSON.stringify(steps.map(({ boxes, ...s }) => s), null, 2));

  // ---- site files (built locally, nothing remote is written) ----
  const SITE = path.join(OUT, 'site');
  fs.mkdirSync(path.join(SITE, 'images'), { recursive: true });
  const rows = await get(`${U}/rest/v1/ethscriptions?slug=eq.${SLUG}&tokenId=in.(${ids.join(',')})&select=hashId,sha,tokenId`);
  if (rows.length !== 21) throw new Error('ethscriptions rows ' + rows.length);
  const attrFile = await get(`${U}/storage/v1/object/public/data/${SLUG}_attributes.json`);
  fs.writeFileSync(path.join(OUT, 'backup', `${SLUG}_attributes.live.json`), JSON.stringify(attrFile));
  const before = Object.keys(attrFile).length;
  const sitePlan = [], vals = [];
  for (const id of ids) {
    const row = rows.find((r) => r.tokenId === id);
    if (!row) throw new Error('no site row for ' + id);
    const newSha = sha256(uris[id]);
    if (attrFile[newSha]) throw new Error('new sha already in attributes file ' + id);
    if (!attrFile[row.sha]) throw new Error('old sha missing from attributes file ' + id);
    const kv = traits[id].keys.map((k, i) => ({ k, v: traits[id].vals[i] })).filter((x) => x.k !== 'Attribute Count');
    const values = {};
    for (const { k, v } of kv) values[k] = k in values ? [].concat(values[k], v) : v;
    delete attrFile[row.sha];
    attrFile[newSha] = kv;
    fs.writeFileSync(path.join(SITE, 'images', newSha), Buffer.from(uris[id].split('base64,')[1], 'base64'));
    sitePlan.push({ tokenId: id, from: src[id], hashId: row.hashId, oldSha: row.sha, newSha, values });
    vals.push(`  (${sqlStr(row.hashId)}, ${id}, ${sqlStr(row.sha)}, ${sqlStr(newSha)}, ${sqlStr(JSON.stringify(values))})`);
  }
  if (Object.keys(attrFile).length !== before) throw new Error('attributes file entry count changed');
  const turtles = Object.values(attrFile).filter((x) => x.some((e) => e.k === 'Animal' && e.v === 'Turtle')).length;
  fs.writeFileSync(path.join(SITE, `${SLUG}_attributes.json`), JSON.stringify(attrFile));
  fs.writeFileSync(path.join(SITE, 'plan.json'), JSON.stringify(sitePlan, null, 2));
  fs.writeFileSync(path.join(SITE, 'update.sql'),
    `-- Restore 21: point 21 turtle rows at the restored phunks. One statement; expect 21 and 21.\nwith v(hash, tid, old_sha, new_sha, vals) as (values\n${vals.join(',\n')}\n),\n`
    + `e as (\n  update public.ethscriptions t set sha = v.new_sha from v\n  where t."hashId" = v.hash and t.slug = '${SLUG}' and t.sha = v.old_sha\n  returning t."tokenId"\n),\n`
    + `a as (\n  update public.attributes_new t set sha = v.new_sha, "values" = v.vals::jsonb from v\n  where t.slug = '${SLUG}' and t."tokenId" = v.tid and t.sha = v.old_sha\n  returning t."tokenId"\n)\n`
    + `select (select count(*) from e) as ethscriptions_updated, (select count(*) from a) as attributes_updated;\n`);
  console.log(`built ${OUT}: steps ${steps.map((s) => s.n).join(' ')}, site files; attributes file turtles after = ${turtles}`);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
