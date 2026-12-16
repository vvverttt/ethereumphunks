// Upgrade-safety check: LIVE QP market implementation (V4, 0x66aa...F9f2) -> V5.
// Compares V4 (what the proxy runs today) with V5 using OpenZeppelin's validator.
// The older V2-as-deployed -> V4 step is covered by validate-qpmarket-v4.ts plus the
// slot-by-slot check in check-qpmarket-v5-layout.py (OZ's validator can't follow that step
// because V3/V4 put their variables after V2's shrunk gap; the python check proves every
// live slot is unchanged).
//   npx hardhat run scripts/validate-qpmarket-v5.ts
import { ethers, upgrades } from 'hardhat';
async function main() {
  const V4 = await ethers.getContractFactory('contracts/QuantumPhunksMarketMultiV4.sol:QuantumPhunksMarketMultiV4');
  const V5 = await ethers.getContractFactory('contracts/QuantumPhunksMarketMultiV5.sol:QuantumPhunksMarketMultiV5');
  await upgrades.validateImplementation(V5, { kind: 'uups' });
  console.log('  [OK] V5 implementation is upgrade-safe (no constructor state, no selfdestruct/delegatecall, UUPS)');
  await upgrades.validateUpgrade(V4, V5, { kind: 'uups' });
  console.log('  [OK] storage layout compatible: live V4 -> V5 (uups)');
  const bc = (await V5.getDeployTransaction()).data as string;
  console.log(`  init code ${(bc.length - 2) / 2} bytes`);
}
main().catch((e) => { console.error('FAIL:', (e.message || '').split('\n').slice(0, 12).join('\n')); process.exitCode = 1; });
