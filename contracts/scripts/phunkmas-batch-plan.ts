// Phunkmas: rehearse adding the not-yet-minted pieces of phunksmas_items.json to the LIVE contract on a
// mainnet fork, as quantumphunks.eth (the owner), and write the exact transactions to send.
//
//   PLAN_OUT=<dir> [FORK_RPC=https://eth.drpc.org] npx hardhat run scripts/phunkmas-batch-plan.ts
//
// Order per piece, as the deploy script: still images -> creation animations (<=30 KB parts) -> traits ->
// mint to quantumphunks.eth. Every tx is sent on the fork and measured; the plan carries each tx's calldata,
// measured gas and an on-chain check the send page uses to skip what is already done.
// Sends nothing to mainnet.
import fs from "fs";
import path from "path";
import { ethers, network } from "hardhat";

const ADDR = "0x677bec0663F66EffEF56C6DC31d64616C29526F9";       // Phunkmas (live)
const QP = "0x19d57A31b982d3d75c16358795A4D19c803e4A72";         // quantumphunks.eth, the owner
const IMG_BATCH = 6;
const ANIM_PART = 30_000;
const TX_CAP = 16_500_000n;
const ABI = [
  "function owner() view returns (address)",
  "function ownerOfRaw(uint256) view returns (address)",
  "function isImageSet(uint256) view returns (bool)",
  "function tokenImage(uint256) view returns (string)",
  "function tokenAnimation(uint256) view returns (string)",
  "function animationInfo(uint256) view returns (uint256 chunks, uint256 bytesStored)",
  "function hasTrait(uint256,string,string) view returns (bool)",
  "function tokenURI(uint256) view returns (string)",
  "function setTokenImageBatch(uint256[] ts, string[] vs)",
  "function setTokenAnimation(uint256 t, string v)",
  "function addTokenAnimationChunk(uint256 t, string piece)",
  "function batchSetTraits(uint256[] ids, string[][] keys, string[][] vals)",
  "function ownerMintBatch(address to, uint256[] ids)",
];

async function main() {
  const out = process.env.PLAN_OUT;
  if (!out) throw new Error("set PLAN_OUT");
  await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: process.env.FORK_RPC || "https://eth.drpc.org" } }] });
  await network.provider.request({ method: "hardhat_impersonateAccount", params: [QP] });
  await network.provider.request({ method: "hardhat_setBalance", params: [QP, "0x56BC75E2D63100000"] });
  const signer = await ethers.getSigner(QP);
  const c = new ethers.Contract(ADDR, ABI, signer);
  const iface = c.interface;
  if ((await c.owner()).toLowerCase() !== QP.toLowerCase()) throw new Error("owner is not quantumphunks.eth");

  const gen = path.join(__dirname, "generated");
  const all = JSON.parse(fs.readFileSync(path.join(gen, "phunksmas_items.json"), "utf8")).items;
  const items: any[] = [];
  for (const it of all) {
    const id = Number(it.tokenId);
    if ((await c.ownerOfRaw(id)) !== ethers.ZeroAddress) continue;   // already minted on mainnet
    if (await c.isImageSet(id)) throw new Error(`#${id} has an image on mainnet but is not minted: look first`);
    const f = path.join(gen, "phunksmas_animations", `${id}.txt`);
    items.push({ ...it, id, anim: fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : null });
  }
  console.log(`to add: ${items.length} pieces (${items.map((i) => i.id).join(", ")})`);

  const txs: any[] = [];
  const send = async (label: string, kind: string, ids: number[], data: string, check: any) => {
    const tx = await signer.sendTransaction({ to: ADDR, data, gasLimit: TX_CAP });
    const r = await tx.wait();
    if (!r || r.status !== 1) throw new Error(`${label} reverted`);
    txs.push({ label, kind, ids, data, gas: Number(r.gasUsed), check });
    console.log(`  ${label.padEnd(44)} ${(Number(r.gasUsed) / 1e6).toFixed(2)}M gas`);
  };

  // 1. still images
  for (let i = 0; i < items.length; i += IMG_BATCH) {
    const g = items.slice(i, i + IMG_BATCH);
    await send(`stills ${g.map((x) => "#" + x.id).join(" ")}`, "image", g.map((x) => x.id),
      iface.encodeFunctionData("setTokenImageBatch", [g.map((x) => x.id), g.map((x) => x.image)]),
      { fn: "image", items: g.map((x) => ({ id: x.id, len: x.image.length })) });
  }
  // 2. creation animations, in parts
  for (const x of items) {
    if (!x.anim) continue;
    const parts: string[] = [];
    for (let k = 0; k < x.anim.length; k += ANIM_PART) parts.push(x.anim.slice(k, k + ANIM_PART));
    let stored = 0;
    for (let k = 0; k < parts.length; k++) {
      stored += parts[k].length;
      await send(`animation #${x.id} ${x.character}${parts.length > 1 ? ` part ${k + 1}/${parts.length}` : ""}`, "anim", [x.id],
        k === 0 ? iface.encodeFunctionData("setTokenAnimation", [x.id, parts[k]])
                : iface.encodeFunctionData("addTokenAnimationChunk", [x.id, parts[k]]),
        // done when the stored animation has reached at least this many bytes (parts go in order)
        { fn: "anim", id: x.id, part: k + 1, parts: parts.length, bytesAfter: stored, total: x.anim.length });
    }
  }
  // 3. traits: as many tokens per tx as fit under the cap
  let rest = items.slice();
  while (rest.length) {
    let n = rest.length;
    for (;;) {
      const g = rest.slice(0, n);
      const data = iface.encodeFunctionData("batchSetTraits", [g.map((x) => x.id),
        g.map((x) => x.attributes.map((a: any) => a.trait_type)), g.map((x) => x.attributes.map((a: any) => String(a.value)))]);
      const est = await ethers.provider.estimateGas({ from: QP, to: ADDR, data }).catch(() => TX_CAP + 1n);
      if (est <= (TX_CAP * 9n) / 10n || n === 1) {
        const last = (x: any) => x.attributes[x.attributes.length - 1];
        await send(`traits ${g.length} pieces`, "traits", g.map((x) => x.id), data,
          { fn: "traits", items: g.map((x) => ({ id: x.id, key: last(x).trait_type, val: String(last(x).value) })) });
        rest = rest.slice(n);
        break;
      }
      n = Math.ceil(n / 2);
    }
  }
  // 4. mint to quantumphunks.eth
  await send(`mint ${items.length} to quantumphunks.eth`, "mint", items.map((x) => x.id),
    iface.encodeFunctionData("ownerMintBatch", [QP, items.map((x) => x.id)]), { fn: "mint", ids: items.map((x) => x.id) });

  // verify the end state, byte for byte, and that every tokenURI still reads under the 16M cap
  let worstRead = 0n;
  for (const x of items) {
    if ((await c.tokenImage(x.id)) !== x.image) throw new Error(`#${x.id} still differs`);
    if (x.anim && (await c.tokenAnimation(x.id)) !== x.anim) throw new Error(`#${x.id} animation differs`);
    if ((await c.ownerOfRaw(x.id)).toLowerCase() !== QP.toLowerCase()) throw new Error(`#${x.id} not minted to QP`);
    const json = JSON.parse(Buffer.from((await c.tokenURI(x.id)).split(",")[1], "base64").toString("utf8"));
    if (json.attributes.length !== x.attributes.length) throw new Error(`#${x.id} trait count differs`);
    const g = await ethers.provider.estimateGas({ to: ADDR, data: iface.encodeFunctionData("tokenURI", [x.id]) });
    if (g > worstRead) worstRead = g;
  }
  const total = txs.reduce((s, t) => s + t.gas, 0);
  console.log(`\n${txs.length} txs, ${total.toLocaleString()} gas; all ${items.length} verified byte-identical, minted to quantumphunks.eth; worst tokenURI read ${(Number(worstRead) / 1e6).toFixed(2)}M`);
  for (const gw of [0.05, 0.09, 0.2]) console.log(`  at ${gw} gwei: ${(total * gw / 1e9).toFixed(5)} ETH`);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "plan.json"), JSON.stringify({
    contract: ADDR, owner: QP, builtAt: new Date().toISOString(), totalGas: total,
    pieces: items.map((x) => ({ id: x.id, character: x.character })), txs,
  }));
}

main().catch((e) => { console.error(e); process.exit(1); });
