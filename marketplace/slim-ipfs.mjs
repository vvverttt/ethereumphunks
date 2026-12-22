// Trim the IPFS build to what the pin itself has to serve.
//
//   node slim-ipfs.mjs --config mainnet-ipfs
//
// Pinata Free caps an account at 500 files, and every file counts. Two groups in the build
// are never read from the pin:
//
//   static/images/*   what build-sprite.mjs left unpacked (EthsRocks drawings, animated
//                     pieces). environment.mainnet-ipfs.ts points imageCdnUrl at
//                     quantumphunks.com, so these load from the Pages copy.
//   assets/og/*       link-preview cards. og:image always names quantumphunks.com.
//
// Run last: build-sprite has to see every image first, and prerender-meta hashes the cards
// from src/, not from here.

import fs from 'fs';
import path from 'path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const i = process.argv.indexOf('--config');
if (i === -1) { console.error('usage: node slim-ipfs.mjs --config <name>'); process.exit(1); }
const BUILD = path.join(
  HERE,
  JSON.parse(fs.readFileSync(path.join(HERE, 'angular.json'), 'utf8'))
    .projects['etherphunks-market'].architect.build.configurations[process.argv[i + 1]].outputPath.base,
  'browser',
);
if (!fs.existsSync(path.join(BUILD, 'index.html'))) { console.error(`no index.html in ${BUILD}`); process.exit(1); }

const count = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter(f => fs.statSync(path.join(dir, f)).isFile()).length : 0;
let removed = 0;
for (const rel of ['static/images', 'assets/og', 'assets/images/dystolabz-mark.png']) {
  const p = path.join(BUILD, rel);
  if (!fs.existsSync(p)) continue;
  removed += fs.statSync(p).isDirectory() ? count(p) : 1;
  fs.rmSync(p, { recursive: true, force: true });
}
const left = count(BUILD);
console.log(`slim-ipfs: removed ${removed} files; ${left} files left in ${BUILD}`);

// Pinata Free allows 500 files for the whole account, so the pin must fit with room to spare.
// Fail the build rather than hand over a folder that cannot be uploaded.
const LIMIT = 500, WARN = 450;
if (left >= LIMIT) {
  console.error(`slim-ipfs: ${left} files is over Pinata Free's ${LIMIT}-file limit. Do not pin this folder.`);
  process.exit(1);
}
if (left > WARN) console.warn(`slim-ipfs: WARNING ${left} files, close to Pinata Free's ${LIMIT} (account-wide).`);
else console.log(`slim-ipfs: ${left}/${LIMIT} files, fits Pinata Free (delete the previous pin first).`);
