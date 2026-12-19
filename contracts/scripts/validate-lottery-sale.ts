import { ethers, upgrades } from 'hardhat';
// Live lottery 0x7028 runs PhilipLotteryV67Erc721PrizeSafe (impl 0x1906…E470). Check the Phupreme sale upgrade keeps its layout.
async function main() {
  const Old = await ethers.getContractFactory('contracts/PhilipLotteryV67_PrizeSafe.sol:PhilipLotteryV67Erc721PrizeSafe');
  const New = await ethers.getContractFactory('contracts/PhilipLotteryV67_Sale.sol:PhilipLotteryV67Erc721Sale');
  await upgrades.validateUpgrade(Old, New, { kind: 'uups' });
  console.log('  [OK] storage layout compatible: PrizeSafe -> Sale (uups)');
  const bc = (await New.getDeployTransaction()).data as string;
  console.log(`  init code ${(bc.length - 2) / 2} bytes`);
}
main().catch((e) => { console.error(e); process.exit(1); });
