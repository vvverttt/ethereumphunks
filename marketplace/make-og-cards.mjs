// Draw the 1200×630 link-preview cards in src/assets/og/ (one per page and collection).
//
//   node make-og-cards.mjs            # all cards
//   node make-og-cards.mjs auction    # just the named ones
//
// Each card is a small HTML page (the site's own fonts, wordmarks and pixel art, inlined)
// screenshotted by headless Chrome or Edge. The PNGs are committed, so a normal build needs
// neither a browser nor this script: re-run it only when a card should change. Pixel art comes
// from .image-cache/{sha}.png (filled by bundle-static-assets.mjs) and the preview pools in the
// last build's data/collections.json.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { COLLECTIONS, PAGES } from './og-pages.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const SRC = path.join(HERE, 'src');
const OUT = path.join(SRC, 'assets', 'og');
const CACHE = path.join(HERE, '.image-cache');
fs.mkdirSync(OUT, { recursive: true });

const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
];
const BROWSER = BROWSERS.find(b => fs.existsSync(b));
if (!BROWSER) { console.error('no Chrome/Edge found'); process.exit(1); }

// Preview pools from the newest build that has one.
const dist = path.join(HERE, 'dist');
const poolFile = fs.readdirSync(dist)
  .map(d => path.join(dist, d, 'browser', 'data', 'collections.json'))
  .filter(f => fs.existsSync(f))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
if (!poolFile) { console.error('no dist/*/browser/data/collections.json — run a build first'); process.exit(1); }
const POOLS = JSON.parse(fs.readFileSync(poolFile, 'utf8')).collections;

const b64 = f => fs.readFileSync(f).toString('base64');
const font = (family, file, fmt) =>
  `@font-face{font-family:'${family}';src:url(data:font/${fmt};base64,${b64(path.join(SRC, 'assets/fonts', file))}) format('${fmt === 'ttf' ? 'truetype' : 'woff2'}');}`;
const FONTS = font('Pix', '04B_30__.TTF', 'ttf') + font('Retro', 'retro-computer.woff2', 'woff2') + font('Jost', 'jost.woff2', 'woff2');

/** n pieces from a collection's preview pool, spread across it so they differ. */
function pieces(slug, n) {
  const pool = (POOLS[slug]?.previews || []).filter(p => fs.existsSync(path.join(CACHE, `${p.sha}.png`)));
  if (!pool.length) return [];
  const step = pool.length / n;
  return Array.from({ length: Math.min(n, pool.length) }, (_, i) => pool[Math.floor(i * step)])
    .map(p => `data:image/png;base64,${b64(path.join(CACHE, `${p.sha}.png`))}`);
}

function wordmark(slug, colour) {
  const svg = fs.readFileSync(path.join(SRC, 'assets/wordmarks', `${slug}.svg`), 'utf8')
    .replace(/fill="#[0-9a-fA-F]{3,8}"/g, `fill="${colour}"`);
  return `<img class="wm" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">`;
}

const asset = (rel, mime) => `data:${mime};base64,${b64(path.join(SRC, 'assets', rel))}`;

/**
 * One card. `head` is the big element (wordmark, logo or pixel title), `tiles` the pixel art
 * row, `tile` the square behind each piece.
 */
function card({ bg, fg, accent, tile, head, tiles, foot }) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${FONTS}
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:1200px;height:630px;overflow:hidden}
  body{background:${bg};color:${fg};display:flex;flex-direction:column;align-items:center;justify-content:center;gap:42px;font-family:'Jost',sans-serif;position:relative}
  .brand{position:absolute;top:34px;left:44px;font-family:'Retro';font-size:22px;letter-spacing:.12em;color:${accent}}
  .host{position:absolute;bottom:34px;right:44px;font-family:'Retro';font-size:18px;letter-spacing:.08em;color:${fg};opacity:.75}
  .head{display:flex;align-items:center;justify-content:center;max-width:1080px}
  .wm{max-width:1040px;max-height:118px;width:auto;height:auto}
  .title{font-family:'Pix';font-size:96px;line-height:1;color:${accent};text-align:center;letter-spacing:.02em}
  .logo{height:150px;image-rendering:pixelated}
  .row{display:flex;gap:22px}
  .row img{width:170px;height:170px;image-rendering:pixelated;background:${tile};display:block}
  .foot{position:absolute;bottom:34px;left:44px;font-size:24px;font-weight:600;color:${fg};opacity:.9}
  </style></head><body>
  <div class="brand">QUANTUMPHUNKS MARKET</div>
  <div class="head">${head}</div>
  ${tiles.length ? `<div class="row">${tiles.map(s => `<img src="${s}">`).join('')}</div>` : ''}
  ${foot ? `<div class="foot">${foot}</div>` : ''}
  <div class="host">quantumphunks.eth.limo</div>
  </body></html>`;
}

const pix = t => `<div class="title">${t}</div>`;
const LIME = '#c3ff00', PINK = '#ff04b4';

const CARDS = {};
for (const [slug, c] of Object.entries(COLLECTIONS)) {
  CARDS[slug] = () => card({
    bg: c.bg, fg: '#ffffff', accent: c.accent, tile: c.tile,
    head: wordmark(slug, c.accent), tiles: pieces(slug, 5), foot: 'Buy · Sell · Bid',
  });
}
const P = COLLECTIONS.phunksmas, V = COLLECTIONS.cryptophunksv67;
Object.assign(CARDS, {
  auction: () => card({
    bg: P.accent, fg: '#ffffff', accent: '#ffffff', tile: P.tile,
    head: pix('AUCTION HOUSE'), tiles: pieces('phunksmas', 5), foot: 'Phunkmas · live now · bid on-chain',
  }),
  phupreme: () => card({
    bg: '#ffffff', fg: '#111111', accent: PINK, tile: V.tile,
    head: `<img class="logo" src="${asset('images/phupreme-badge.svg', 'image/svg+xml')}" style="image-rendering:auto;height:170px">`,
    tiles: pieces('cryptophunksv67', 5), foot: 'Coming soon',
  }),
  'phleeca-bank': () => card({
    bg: '#0b1f3a', fg: '#ffffff', accent: LIME, tile: V.tile,
    head: pix('PHLEECA BANK'), tiles: pieces('cryptophunksv67', 5), foot: 'Your holdings, at the ATM',
  }),
  'phederal-reserve': () => card({
    bg: '#0b1f3a', fg: '#ffffff', accent: '#ffd84d', tile: V.tile,
    head: pix('PHEDERAL<br>RESERVE'), tiles: pieces('cryptophunksv67', 5), foot: 'Holder stats',
  }),
  'shell-archive': () => card({
    bg: '#2e9e3f', fg: '#ffffff', accent: '#a6e22e', tile: '#1d6b29',
    head: `<img class="logo" src="${asset('images/shell-archive-turtle.gif', 'image/gif')}" style="height:180px;margin-right:36px">${pix('SHELL<br>ARCHIVE')}`,
    tiles: [], foot: 'The references behind QuantumPhunks',
  }),
  about: () => card({
    bg: LIME, fg: '#111111', accent: PINK, tile: V.tile,
    head: pix('DYSTOLABZ'),
    tiles: ['cryptophunksv67', 'missing-phunks', 'dysto-phunks', 'phikings', 'phunklloween', 'phunksmas']
      .map(s => pieces(s, 1)[0]).filter(Boolean),
    foot: 'About us',
  }),
});

// Every card a page or collection points at must exist.
for (const p of PAGES) if (p.card !== 'home' && !CARDS[p.card]) { console.error(`no card for ${p.card}`); process.exit(1); }

const want = process.argv.slice(2);
const names = want.length ? want : Object.keys(CARDS);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'og-'));
for (const name of names) {
  if (!CARDS[name]) { console.error(`unknown card ${name}`); process.exit(1); }
  const html = path.join(tmp, `${name}.html`);
  fs.writeFileSync(html, CARDS[name]());
  const png = path.join(OUT, `${name}.png`);
  execFileSync(BROWSER, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--window-size=1200,630', '--virtual-time-budget=3000', `--screenshot=${png}`,
    'file:///' + html.replace(/\\/g, '/'),
  ], { stdio: 'ignore' });
  console.log(`${name}.png  ${fs.statSync(png).size} bytes`);
}
fs.rmSync(tmp, { recursive: true, force: true });
