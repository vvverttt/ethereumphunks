// Layout check: LIVE QP market (V2 as deployed, __gap[38]) -> V4 (V3 low-price fee + V4 listing fixes).
// The repo's V2 source has its gap shrunk for V3/V4, so the live layout is restored from git as
// test-helpers/QuantumPhunksMarketMultiV2Live.sol (contract renamed, nothing else changed).
//   npx hardhat run scripts/validate-qpmarket-v4.ts
import { ethers, upgrades } from 'hardhat';
async function main() {
  const Live = await ethers.getContractFactory('contracts/test-helpers/QuantumPhunksMarketMultiV2Live.sol:QuantumPhunksMarketMultiV2Live');
  const V4 = await ethers.getContractFactory('contracts/QuantumPhunksMarketMultiV4.sol:QuantumPhunksMarketMultiV4');
  await upgrades.validateUpgrade(Live, V4, { kind: 'uups' });
  console.log('  [OK] storage layout compatible: live V2 -> V4 (uups)');
  const bc = (await V4.getDeployTransaction()).data as string;
  console.log(`  init code ${(bc.length - 2) / 2} bytes`);
}
main().catch((e) => { console.error('FAIL:', (e.message || '').split('\n').slice(0, 12).join('\n')); process.exitCode = 1; });
