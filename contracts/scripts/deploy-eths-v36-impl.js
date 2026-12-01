/**
 * Deploy the EtherPhunksMarketV3_6 IMPLEMENTATION only (no proxy, no upgrade).
 * quantumphunks.eth then upgrades the ethscriptions market (Transparent proxy 0xa48a…0BfA) on Etherscan:
 *   ProxyAdmin 0x1E0f…1c26 → Write → upgradeAndCall(0xa48a43186612B179C0bc68Ea34B4932549a70BfA, <impl>, 0x)
 *
 * ORDER: push the frontend that calls batchBuyPhunkFrom FIRST. V3_6 retires batchBuyPhunk.
 *
 * Vanilla ethers (dodges the hardhat-ethers contract-creation bug).
 * Env:
 *   MAINNET_PK          deployer key (a burner; gets no role). Read from contracts/.env.deploy if present.
 *   MAINNET_RPC_URL     default eth.drpc.org (not the site's/indexer's RPC)
 *   MAX_GWEI            default 0.15 (waits while the base fee is above it)
 *   CONFIRM_MAINNET=yes required on chain 1, otherwise it only prints what it would do
 *
 * Build + checks first:
 *   npx hardhat compile && npx hardhat run scripts/validate-eths-v36.ts
 *   forge test --match-path "foundry-test/EthsMarketV3_6*.t.sol" (+ RUN_FORK=1 for the fork rehearsal)
 */
const fs = require('fs'), path = require('path');
require('dotenv').config();
const DEPLOY_ENV = path.join(__dirname, '..', '.env.deploy');
if (fs.existsSync(DEPLOY_ENV)) require('dotenv').config({ path: DEPLOY_ENV, override: true });
const { ethers } = require('ethers');

const RPC = process.env.MAINNET_RPC_URL || 'https://eth.drpc.org';
const MARKET = '0xa48a43186612B179C0bc68Ea34B4932549a70BfA';
const PROXY_ADMIN = '0x1E0fE955Ee24d5766E76cE69810496dc30A11c26';
const QP = '0x19d57A31b982d3d75c16358795A4D19c803e4A72';
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const MAX_GWEI = Number(process.env.MAX_GWEI || '0.15');
const CAP = ethers.parseUnits(String(MAX_GWEI), 'gwei');
const ART = path.join(process.env.TEMP || process.env.TMP, 'ethereumphunks-hardhat', 'artifacts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fees(prov) {
  for (;;) {
    const base = (await prov.getBlock('latest')).baseFeePerGas;
    if (base <= CAP) {
      const room = CAP - base;
      return { maxFeePerGas: CAP, maxPriorityFeePerGas: room < 2_000_000n ? room : 2_000_000n };
    }
    console.log(`  base ${ethers.formatUnits(base, 'gwei')} gwei > cap ${MAX_GWEI}, waiting 30s`);
    await sleep(30_000);
  }
}

const slotAddr = (v) => ethers.getAddress('0x' + v.slice(26));

async function main() {
  const prov = new ethers.JsonRpcProvider(RPC, undefined, { batchMaxCount: 1 });
  const { chainId } = await prov.getNetwork();

  // Pre-flight: the proxy is still wired the way the audit + fork rehearsal assumed.
  const admin = slotAddr(await prov.getStorage(MARKET, ADMIN_SLOT));
  if (admin !== PROXY_ADMIN) throw new Error(`market admin is ${admin}, expected ${PROXY_ADMIN}: stop`);
  const pa = new ethers.Contract(PROXY_ADMIN, ['function owner() view returns (address)'], prov);
  if ((await pa.owner()) !== QP) throw new Error('ProxyAdmin owner is not quantumphunks.eth: stop');
  const cur = slotAddr(await prov.getStorage(MARKET, IMPL_SLOT));
  const m = new ethers.Contract(MARKET, ['function supportsBatchBuyFrom() pure returns (bool)'], prov);
  const already = await m.supportsBatchBuyFrom().catch(() => false);
  console.log(`market ${MARKET}\n  current impl ${cur}${already ? '  (ALREADY V3_6)' : ''}\n  ProxyAdmin ${admin} owned by quantumphunks.eth`);
  if (already) return;

  const art = JSON.parse(fs.readFileSync(
    path.join(ART, 'contracts/V2MainnetUpgrade/EtherPhunksMarketV3_6.sol/EtherPhunksMarketV3_6.json'), 'utf8'));
  console.log(`  V3_6 init code ${(art.bytecode.length - 2) / 2} bytes`);

  if (chainId === 1n && process.env.CONFIRM_MAINNET !== 'yes') {
    console.log('\nDry run (chain 1). Set CONFIRM_MAINNET=yes to broadcast the implementation deploy.');
    return;
  }
  if (!process.env.MAINNET_PK) throw new Error('MAINNET_PK not set');
  const w = new ethers.Wallet(process.env.MAINNET_PK.replace(/^0x/, ''), prov);
  console.log(`chain ${chainId}  deployer ${w.address}  balance ${ethers.formatEther(await prov.getBalance(w.address))} ETH`);

  const nonce = await prov.getTransactionCount(w.address, 'latest');
  const c = await new ethers.ContractFactory(art.abi, art.bytecode, w).deploy({ ...(await fees(prov)), nonce });
  const r = await c.deploymentTransaction().wait();
  const impl = await c.getAddress();
  console.log(`EtherPhunksMarketV3_6 implementation ${impl}  (${r.gasUsed} gas, tx ${r.hash})`);

  const calldata = new ethers.Interface(['function upgradeAndCall(address,address,bytes) payable'])
    .encodeFunctionData('upgradeAndCall', [MARKET, impl, '0x']);
  const rec = { chainId: Number(chainId), impl, tx: r.hash, gasUsed: r.gasUsed.toString(), deployer: w.address,
    at: new Date().toISOString(), proxyAdmin: PROXY_ADMIN, upgradeCalldata: calldata };
  fs.mkdirSync(path.join(__dirname, 'generated'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'generated', `_eths_v36_impl_deploy${chainId === 1n ? '' : '_' + chainId}.json`), JSON.stringify(rec, null, 2));
  console.log(`\nNext (quantumphunks.eth, Etherscan → ProxyAdmin ${PROXY_ADMIN} → Write Contract):\n  upgradeAndCall(${MARKET}, ${impl}, 0x)`);
  console.log(`Then verify: npx hardhat verify ${impl}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
