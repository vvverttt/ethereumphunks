// Give every shareable route its own link preview (title, description, card image).
//
//   node prerender-meta.mjs --config <name> --layout dir    # IPFS / eth.limo: auction/index.html
//   node prerender-meta.mjs --config <name> --layout html   # Cloudflare Pages: auction.html
//
// Writes a copy of the built index.html per route in og-pages.mjs with the <head> tags
// rewritten. The app itself is unchanged: the copy loads the same bundle and the router takes
// over as usual. Only crawlers, which read the head and never run the JS, see a difference.
//
// Why two layouts: an IPFS gateway answers /auction from auction/index.html (after a 301 to
// /auction/), and never tries auction.html. Cloudflare Pages serves auction.html at /auction
// with no redirect, and would 308 /auction to /auction/ for a folder. Both hosts keep their
// catch-all `/* /index.html 200` for everything not written here, so nothing else changes.

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { allRoutes, SITE_URL, CARD_HOST } from './og-pages.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const arg = k => { const i = process.argv.indexOf(k); return i === -1 ? null : process.argv[i + 1]; };
const CONFIG = arg('--config');
const LAYOUT = arg('--layout');
// --top: only the stand-alone pages and each collection's landing page (14 files instead of
// 98), for the IPFS pin, which Pinata Free caps at 500 files. Sub-pages keep the home card.
const TOP = process.argv.includes('--top');
if (!(CONFIG || arg('--build')) || !['dir', 'html'].includes(LAYOUT)) {
  console.error('usage: node prerender-meta.mjs (--config <name> | --build <browserDir>) --layout dir|html'); process.exit(1);
}
const BUILD = arg('--build') || path.join(
  HERE,
  JSON.parse(fs.readFileSync(path.join(HERE, 'angular.json'), 'utf8'))
    .projects['etherphunks-market'].architect.build.configurations[CONFIG].outputPath.base,
  'browser',
);
const INDEX = path.join(BUILD, 'index.html');
if (!fs.existsSync(INDEX)) { console.error(`no index.html in ${BUILD}`); process.exit(1); }
const base = fs.readFileSync(INDEX, 'utf8');

const esc = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Content hash in the image URL, so a redrawn card is a new URL and X/Discord fetch it again
// instead of showing the copy they cached.
const cardUrl = name => {
  // Hashed from the source copy, so the build may drop its own assets/og (slim-ipfs.mjs).
  const file = path.join(HERE, 'src', 'assets', 'og', `${name}.png`);
  if (!fs.existsSync(file)) throw new Error(`missing card ${file} (run make-og-cards.mjs)`);
  const v = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
  return `${CARD_HOST}/assets/og/${name}.png?v=${v}`;
};

/** Replace the content of one existing tag; fail loudly if index.html no longer has it. */
function setMeta(html, attr, key, value) {
  const re = new RegExp(`(<meta ${attr}="${key.replace(/[.:]/g, '\\$&')}" content=")[^"]*(")`);
  if (!re.test(html)) throw new Error(`index.html has no <meta ${attr}="${key}">`);
  return html.replace(re, `$1${esc(value)}$2`);
}

let written = 0;
for (const r of allRoutes().filter(r => !TOP || !r.path.includes('/'))) {
  const img = cardUrl(r.card);
  const url = `${SITE_URL}/${r.path}`;
  let html = base.replace(/<title>[^<]*<\/title>/, `<title>${esc(r.title)}</title>`);
  html = setMeta(html, 'name', 'description', r.desc);
  for (const [k, v] of [
    ['og:title', r.title], ['og:description', r.desc], ['og:url', url],
    ['og:image', img], ['og:image:secure_url', img], ['og:image:alt', r.title],
  ]) html = setMeta(html, 'property', k, v);
  for (const [k, v] of [
    ['twitter:title', r.title], ['twitter:description', r.desc],
    ['twitter:image', img], ['twitter:image:alt', r.title],
  ]) html = setMeta(html, 'name', k, v);

  const out = LAYOUT === 'dir'
    ? path.join(BUILD, r.path, 'index.html')
    : path.join(BUILD, `${r.path}.html`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  written++;
}
// The homepage itself (plain quantumphunks.eth.limo) gets the home card the same way.
let home = base;
for (const k of ['og:image', 'og:image:secure_url']) home = setMeta(home, 'property', k, cardUrl('home'));
home = setMeta(home, 'name', 'twitter:image', cardUrl('home'));
fs.writeFileSync(INDEX, home);

console.log(`link previews: ${written} routes written (${LAYOUT} layout) in ${BUILD}`);
