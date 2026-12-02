import { ethers, upgrades } from 'hardhat';
// Live auction 0xc1fA (transparent proxy, ProxyAdmin 0xd043) runs EtherPhunksAuctionHouseV7.
async function main() {
  const Old = await ethers.getContractFactory('EtherPhunksAuctionHouseV7');
  const New = await ethers.getContractFactory('EtherPhunksAuctionHouseV8');
  await upgrades.validateUpgrade(Old, New, { kind: 'transparent' });
  console.log('  [OK] storage layout compatible: V7 -> V8 (transparent)');
  const bc = (await New.getDeployTransaction()).data as string;
  console.log(`  init code ${(bc.length - 2) / 2} bytes`);
}
main().catch((e) => { console.error(e); process.exit(1); });
