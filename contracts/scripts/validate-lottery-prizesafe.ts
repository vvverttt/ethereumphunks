import { ethers, upgrades } from 'hardhat';
// Live lottery 0x7028 runs PhilipLotteryV67Erc721WlFix (UUPS). Check the PrizeSafe upgrade keeps its layout.
async function main() {
  const Old = await ethers.getContractFactory('contracts/PhilipLotteryV67_WlRefundFix.sol:PhilipLotteryV67Erc721WlFix');
  const New = await ethers.getContractFactory('contracts/PhilipLotteryV67_PrizeSafe.sol:PhilipLotteryV67Erc721PrizeSafe');
  await upgrades.validateUpgrade(Old, New, { kind: 'uups' });
  console.log('  [OK] storage layout compatible: WlFix -> PrizeSafe (uups)');
  const bc = (await New.getDeployTransaction()).data as string;
  console.log(`  init code ${(bc.length - 2) / 2} bytes`);
}
main().catch((e) => { console.error(e); process.exit(1); });
