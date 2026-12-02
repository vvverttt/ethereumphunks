/**
 * Deploy the Dec 2026 upgrade IMPLEMENTATIONS only (no proxy changes):
 *   1. V67MetaCheck library          (linked into NFT V3)
 *   2. CryptoPhunksV67V3             NFT          proxy 0x67B8…1fe3 (UUPS)
 *   3. PhilipLotteryV67Erc721PrizeSafe lottery    proxy 0x7028…7e61 (UUPS)
 *   4. QuantumPhunksMarketMultiV4    QP market    proxy 0xe977…4b44 (UUPS)
 *   5. EtherPhunksAuctionHouseV8     eths auction proxy 0xc1fA…d031 (Transparent, ProxyAdmin 0xd043…08AD)
 * quantumphunks.eth then upgrades the proxies from the local page upgrade_tool_dec2026/index.html
 * (WalletConnect QR). This script never touches a proxy.
 *
 * Vanilla ethers (dodges the hardhat-ethers contract-creation bug). Resumable: finished steps are
 * kept in scripts/generated/_dec2026_upgrades.<tag>.json and skipped when their code is on chain.
 * Key: ONLY from ~/.secrets/qp-upgrades-deploy.env (or DEPLOY_ENV=<file>); contracts/.env is never read.
 * Env:
 *   DEPLOY_RPC          default https://eth.drpc.org
 *   MAX_GWEI            default 0.15, hard ceiling 0.2 (user rule); waits while the base fee is above it
 *   CONFIRM_MAINNET=yes required on chain 1, otherwise it only prints the plan
 *   TAG                 output tag (default "mainnet"; use "fork" for an anvil rehearsal)
 * Every implementation is checked after deploy: initializers locked, upgrade simulated from quantumphunks.eth.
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
const OUT = path.join(__dirname, 'generated', `_dec2026_upgrades.${TAG}.json`);
const TOOL = path.join(__dirname, '..', '..', 'upgrade_tool_dec2026', TAG === 'mainnet' ? 'deployed.json' : `deployed.${TAG}.json`);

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
  { key: 'lib', art: 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/V67MetaCheck.sol/V67MetaCheck.json' },
  { key: 'nft', art: 'contracts/V2MainnetUpgrade/QuantumPhunksMarket/QuantumPhunksNFTV3.sol/CryptoPhunksV67V3.json', link: true, proxy: P.nft, uups: true },
  { key: 'lottery', art: 'contracts/PhilipLotteryV67_PrizeSafe.sol/PhilipLotteryV67Erc721PrizeSafe.json', proxy: P.lottery, uups: true },
  { key: 'market', art: 'contracts/QuantumPhunksMarketMultiV4.sol/QuantumPhunksMarketMultiV4.json', proxy: P.market, uups: true },
  { key: 'auction', art: 'contracts/V2MainnetUpgrade/EtherPhunksAuctionHouseV8.sol/EtherPhunksAuctionHouseV8.json', proxy: P.auction, uups: false },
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
    if (s.link) bytecode = link(art, st.steps.lib ? st.steps.lib.address : (dry ? '0x' + '11'.repeat(20) : null));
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
  st.checkedAt = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(st, null, 2));
  fs.mkdirSync(path.dirname(TOOL), { recursive: true });
  fs.writeFileSync(TOOL, JSON.stringify({ chainId: st.chainId, lib: st.steps.lib.address, nft: st.steps.nft.address,
    lottery: st.steps.lottery.address, market: st.steps.market.address, auction: st.steps.auction.address }, null, 2));
  console.log(`\nwrote ${OUT}\nwrote ${TOOL}  (the upgrade page reads this)`);
  console.log(`\nVerify on Etherscan:\n  npx hardhat verify ${st.steps.lib.address}\n  npx hardhat verify --libraries <libs.js> ${st.steps.nft.address}   (libs.js: module.exports={V67MetaCheck:'${st.steps.lib.address}'})`);
  for (const k of ['lottery', 'market', 'auction']) console.log(`  npx hardhat verify ${st.steps[k].address}`);
  console.log(`\ndeployer left: ${ethers.formatEther(await prov.getBalance(w.address))} ETH`);
}
main().catch((e) => { console.error(e); process.exit(1); });
