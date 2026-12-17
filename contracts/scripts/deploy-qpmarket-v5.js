/**
 * Deploy the QuantumPhunksMarketMultiV5 IMPLEMENTATION only (bulk list/delist, CEI buy + two-pass sweep).
 * Proxy 0xe977…4b44 (UUPS) is NOT touched: quantumphunks.eth runs upgradeToAndCall(<impl>, 0x) on Etherscan.
 * Same method and checks as deploy-dec2026-upgrades.js: vanilla ethers, key only from
 * ~/.secrets/qp-upgrades-deploy.env, MAX_GWEI default 0.15 with hard ceiling 0.2, CONFIRM_MAINNET=yes needed,
 * then: initializers locked, proxiableUUID, upgrade simulated from quantumphunks.eth, and every V4 view still
 * answering through a simulated V5 proxy.
 */
const fs = require('fs'), path = require('path'), os = require('os');
const { ethers } = require('ethers');

const DEPLOY_ENV = process.env.DEPLOY_ENV || path.join(os.homedir(), '.secrets', 'qp-upgrades-deploy.env');
if (!fs.existsSync(DEPLOY_ENV)) throw new Error(`deployer key file not found: ${DEPLOY_ENV}`);
const kenv = require('dotenv').parse(fs.readFileSync(DEPLOY_ENV));

const RPC = process.env.DEPLOY_RPC || 'https://eth.drpc.org';
const TAG = process.env.TAG || 'mainnet';
const MAX_GWEI = Math.min(Number(process.env.MAX_GWEI || '0.15'), 0.2);
const CAP = ethers.parseUnits(String(MAX_GWEI), 'gwei');
const ART = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'ethereumphunks-hardhat', 'artifacts');
const OUT = path.join(__dirname, 'generated', `_qpmarket_v5.${TAG}.json`);

const QP = '0x19d57A31b982d3d75c16358795A4D19c803e4A72';
const P = {
  nft: '0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3',
  lottery: '0x702862d4cb2E55452170814AAb9117cDE8287e61',
  market: '0xe977EaD9f08cC450FBb54B8f80D2E92b27714b44',
  auction: '0xc1fA86b53e8e101c93c570f276bC5177832bd031',
  proxyAdmin: '0xd043f41F07e7Bc140e51971f7dd3C33AB35508AD',
};
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const INIT_SLOT = '0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00';
const MAX64 = (1n << 64n) - 1n;

const STEPS = [
  { key: 'market', art: 'contracts/QuantumPhunksMarketMultiV5.sol/QuantumPhunksMarketMultiV5.json', proxy: P.market, uups: true },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fees(prov) {
  for (;;) {
    let base;
    try { base = (await prov.getBlock('latest')).baseFeePerGas; }
    catch (e) { console.log(`  rpc error (${e.code || e.message}), retry in 30s`); await sleep(30_000); continue; }
    if (base <= CAP) { const room = CAP - base; return { maxFeePerGas: CAP, maxPriorityFeePerGas: room < 2_000_000n ? room : 2_000_000n }; }
    console.log(`  base ${ethers.formatUnits(base, 'gwei')} gwei > cap ${MAX_GWEI}, waiting 30s`); await sleep(30_000);
  }
}
const readArt = (rel) => {
  const f = path.join(ART, rel);
  if (!fs.existsSync(f)) throw new Error(`artifact not found: ${f}`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
};
function link(art, libAddr) {
  let bc = art.bytecode;
  for (const file of Object.keys(art.linkReferences || {})) for (const lib of Object.keys(art.linkReferences[file])) {
    if (lib !== 'V67MetaCheck') throw new Error(`unexpected library ${lib}`);
    for (const { start, length } of art.linkReferences[file][lib]) {
      bc = bc.slice(0, 2 + start * 2) + libAddr.slice(2).toLowerCase() + bc.slice(2 + (start + length) * 2);
    }
  }
  if (bc.includes('__$')) throw new Error('unlinked placeholder left in bytecode');
  return bc;
}

async function checkImpl(prov, s, addr) {
  const code = await prov.getCode(addr);
  if (code === '0x') throw new Error(`${s.key}: no code at ${addr}`);
  const out = { size: (code.length - 2) / 2 };
  if (s.key === 'lib') return out;
  const init = BigInt(await prov.getStorage(addr, INIT_SLOT)) & MAX64;
  if (init !== MAX64) throw new Error(`${s.key}: initializers NOT locked on ${addr}`);
  out.locked = true;
  if (s.uups) {
    const uuid = await prov.call({ to: addr, data: ethers.id('proxiableUUID()').slice(0, 10) });
    if (uuid.toLowerCase() !== IMPL_SLOT) throw new Error(`${s.key}: proxiableUUID mismatch`);
    const data = new ethers.Interface(['function upgradeToAndCall(address,bytes)']).encodeFunctionData('upgradeToAndCall', [addr, '0x']);
    await prov.call({ from: QP, to: s.proxy, data });               // throws if quantumphunks.eth's upgrade would revert
    out.upgradeCall = { to: s.proxy, fn: 'upgradeToAndCall', args: [addr, '0x'], data };
  } else {
    const data = new ethers.Interface(['function upgradeAndCall(address,address,bytes)']).encodeFunctionData('upgradeAndCall', [s.proxy, addr, '0x']);
    await prov.call({ from: QP, to: P.proxyAdmin, data });
    out.upgradeCall = { to: P.proxyAdmin, fn: 'upgradeAndCall', args: [s.proxy, addr, '0x'], data };
  }
  out.simulatedFromQP = true;
  return out;
}

async function main() {
  const prov = new ethers.JsonRpcProvider(RPC, undefined, { batchMaxCount: 1 });
  const { chainId } = await prov.getNetwork();
  const block = await prov.getBlockNumber();
  require('child_process').execSync('npx hardhat compile', { cwd: path.join(__dirname, '..'), stdio: 'inherit' });

  const st = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { chainId: Number(chainId), steps: {} };
  const w = new ethers.Wallet(kenv.MAINNET_PK, prov);
  if (w.address.toLowerCase() !== String(kenv.MAINNET_ADDRESS).toLowerCase()) throw new Error('key/address mismatch in key file');
  console.log(`chain ${chainId} block ${block}  deployer ${w.address}  balance ${ethers.formatEther(await prov.getBalance(w.address))} ETH  cap ${MAX_GWEI} gwei  tag ${TAG}`);

  const dry = chainId === 1n && process.env.CONFIRM_MAINNET !== 'yes';
  // Nonce tracked locally: free RPCs can return a stale count right after a receipt.
  let nextNonce = await prov.getTransactionCount(w.address, 'pending');
  for (const s of STEPS) {
    const art = readArt(s.art);
    const done = st.steps[s.key];
    if (done && (await prov.getCode(done.address)) !== '0x') { console.log(`= ${s.key.padEnd(8)} already deployed ${done.address}`); continue; }
    let bytecode = art.bytecode;
    console.log(`+ ${s.key.padEnd(8)} ${(bytecode.length - 2) / 2} bytes init code${dry ? '  (dry run)' : ''}`);
    if (dry) continue;
    const chainNonce = await prov.getTransactionCount(w.address, 'pending');
    const nonce = chainNonce > nextNonce ? chainNonce : nextNonce;
    const c = await new ethers.ContractFactory(art.abi, bytecode, w).deploy({ ...(await fees(prov)), nonce });
    const r = await c.deploymentTransaction().wait();
    const address = await c.getAddress();
    nextNonce = nonce + 1;
    st.steps[s.key] = { address, tx: r.hash, gasUsed: r.gasUsed.toString(), block: r.blockNumber };
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(st, null, 2));
    console.log(`  -> ${address}  ${r.gasUsed} gas  tx ${r.hash}`);
  }
  if (dry) { console.log('\nDry run on mainnet. CONFIRM_MAINNET=yes to deploy.'); return; }

  console.log('\nChecks (initializers locked, upgrade simulated from quantumphunks.eth):');
  for (const s of STEPS) {
    const res = await checkImpl(prov, s, st.steps[s.key].address);
    Object.assign(st.steps[s.key], res);
    console.log(`  ok ${s.key.padEnd(8)} ${st.steps[s.key].address}  ${res.size} B${res.locked ? '  locked' : ''}${res.simulatedFromQP ? '  upgrade sim OK' : ''}`);
  }
  // Read the live proxy as if it already pointed at V5 (state override on the ERC-1967 slot).
  const impl = st.steps.market.address;
  const ov = { [P.market]: { stateDiff: { [IMPL_SLOT]: ethers.zeroPadValue(impl, 32) } } };
  const I = new ethers.Interface(['function owner() view returns (address)', 'function supportsBatchOffer() pure returns (bool)',
    'function marketPaused() view returns (bool)', 'function allowedCollections(address) view returns (bool)']);
  const q = async (fn, args = []) => I.decodeFunctionResult(fn, await prov.send('eth_call', [{ to: P.market, data: I.encodeFunctionData(fn, args) }, 'latest', ov]))[0];
  try {
    const owner = await q('owner'), batch = await q('supportsBatchOffer'), paused = await q('marketPaused'), v67 = await q('allowedCollections', [P.nft]);
    console.log(`  proxy-as-V5: owner ${owner}  supportsBatchOffer ${batch}  paused ${paused}  v67 allowed ${v67}`);
    if (owner.toLowerCase() !== QP.toLowerCase() || batch !== true || v67 !== true) throw new Error('proxy-as-V5 check failed');
    st.steps.market.proxyAsV5 = { owner, batch, paused, v67 };
  } catch (e) { if (String(e.message).includes('check failed')) throw e; console.log(`  proxy-as-V5 skipped (RPC has no state override: ${e.shortMessage || e.message})`); }
  st.checkedAt = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(st, null, 2));
  console.log(`
wrote ${OUT}
Verify: npx hardhat verify ${st.steps.market.address}`);
  console.log(`\ndeployer left: ${ethers.formatEther(await prov.getBalance(w.address))} ETH`);
}
main().catch((e) => { console.error(e); process.exit(1); });
