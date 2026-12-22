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
const FONTS = font('Retro', 'retro-computer.woff2', 'woff2');

/** n pieces from a collection's preview pool, spread across it so they differ. */
function pieces(slug, n, offset = 0) {
  const pool = (POOLS[slug]?.previews || []).filter(p => fs.existsSync(path.join(CACHE, `${p.sha}.png`)));
  if (!pool.length) return [];
  const step = pool.length / n;
  return Array.from({ length: Math.min(n, pool.length) }, (_, i) => pool[(Math.floor(i * step) + offset) % pool.length])
    .map(p => `data:image/png;base64,${b64(path.join(CACHE, `${p.sha}.png`))}`);
}

const asset = (rel, mime) => `data:${mime};base64,${b64(path.join(SRC, 'assets', rel))}`;

/** The collection's own logo, as bundled by the last build. */
function collectionIcon(slug) {
  const rel = POOLS[slug]?.image;
  const file = rel && path.join(path.dirname(path.dirname(poolFile)), rel);
  if (!file || !fs.existsSync(file)) return asset('icons/icon-192x192.png', 'image/png');
  return `data:image/${path.extname(file).slice(1)};base64,${b64(file)}`;
}

/**
 * The header logo exactly as the site draws it (header.component.html / .scss): the
 * collection's own lockup SVG (assets/etherphunks-logo-<slug>.svg, or the QuantumPhunks one)
 * with the DystoLabz D (first frame of phunk-animated.png) right after the divider. Each lockup
 * is coloured for its collection's header colour (--base-color), so the card frame uses that.
 */
function lockup(slug) {
  const own = slug && fs.existsSync(path.join(SRC, `assets/etherphunks-logo-${slug}.svg`));
  const logo = asset(own ? `etherphunks-logo-${slug}.svg` : 'quantumphunks-logo.svg', 'image/svg+xml');
  return `<div class="lockup"><img class="lw" src="${logo}"><img class="ld" src="${LABZ}"></div>`;
}

/**
 * One card, laid out like a marketplace share card: a coloured frame with the site logo on
 * top, a panel of characters standing side by side (cropped at the waist line), and a bar
 * along the bottom with the collection icon, its name and the link.
 *   frame / headInk  outer colour and the logo on it
 *   panel            colour behind the characters
 *   bar / barInk     bottom strip and its text
 */
function card({ frame, headInk, smile, logo, panel, bar, barInk, art, icon, name, url }) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${FONTS}
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:1200px;height:630px;overflow:hidden}
  body{background:${frame};position:relative}
  .lockup{position:absolute;top:22px;left:60px;height:76px;width:360px}
  .lockup .lw{position:absolute;left:0;top:0;height:76px;width:auto;display:block}
  .lockup .ld{position:absolute;left:276px;top:2px;height:50px;image-rendering:pixelated;display:block}
  .panel{position:absolute;top:118px;left:60px;width:1080px;height:382px;background:${panel};overflow:hidden;display:flex;justify-content:center;align-items:flex-end}
  .panel .px{width:264px;height:264px;image-rendering:pixelated;display:block;margin:0 -22px;transform:translateY(22px)}
  .panel .sm{width:192px;height:192px;image-rendering:pixelated;display:block;margin:0 -20px;transform:translateY(14px)}
  .panel .rock{height:250px;width:auto;display:block;margin:0 10px 30px}
  .panel img{object-fit:contain}
  .panel .sm.drawn{width:150px;height:200px;margin:0 6px;transform:translateY(4px)}
  img.drawn{image-rendering:auto}
  .panel .big{height:330px;image-rendering:pixelated;transform:translateY(10px)}
  .bar{position:absolute;left:0;right:0;bottom:0;height:130px;background:${bar};display:flex;align-items:center;gap:26px;padding:0 60px}
  .bar img{width:82px;height:82px;image-rendering:pixelated;object-fit:contain;display:block}
  .name{font-family:'Retro';font-size:40px;line-height:1.1;color:${barInk};letter-spacing:.02em}
  .url{font-family:'Retro';font-size:24px;line-height:1.3;color:${barInk};opacity:.7;letter-spacing:.03em}
  </style></head><body>
  ${lockup(logo)}
  <div class="panel">${art}</div>
  <div class="bar">${tag(icon, 'icon')}<div><div class="name">${name.toUpperCase()}</div><div class="url">${url.toUpperCase()}</div></div></div>
  </body></html>`;
}

// Most art is 24×24 pixel art (scaled up hard-edged); EthsRocks are 700×990 drawings, which
// keep their own shape and smooth scaling.
const isDrawing = src => src.startsWith('data:image/png;base64,')
  && Buffer.from(src.slice(22, 22 + 32), 'base64').readUInt32BE(16) > 64;
const tag = (src, cls) => `<img class="${cls}${isDrawing(src) ? ' drawn' : ''}" src="${src}">`;
const row = (srcs, cls = 'px') => srcs.map(s => tag(s, cls)).join('');
// DystoLabz mark, cut from the original social card (assets/social-card.png).
const LABZ = asset('images/dystolabz-mark.png', 'image/png');  // DystoLabz D, frame 0 of phunk-animated.png
const HOST = 'quantumphunks.eth.limo';
const SITE_ICON = asset('icons/icon-192x192.png', 'image/png');
const WHITE = '#ffffff', LIME = '#c3ff00', PINK = '#ff04b4', INK = '#0c141a';
// Every collection on the site, for the home card.
const ALL = ['cryptophunksv67', 'missing-phunks', 'dysto-phunks', 'ethsrocks', 'phikings', 'phunklloween', 'phunksmas'];
const mix = ['cryptophunksv67', 'missing-phunks', 'dysto-phunks', 'phikings', 'phunklloween', 'phunksmas'];

// The header colour behind the logo on the site (--base-color; lime unless the collection sets
// its own), which is what each collection's lockup is coloured for.
const HEADER = { cryptophunksv67: '#67cdff', phunksmas: '#638596' };
const SITE_HEADER = HEADER.cryptophunksv67;  // pages and the homepage sit in the default (v67) theme

const CARDS = {};
for (const [slug, c] of Object.entries(COLLECTIONS)) {
  CARDS[slug] = () => card({
    frame: HEADER[slug] || LIME, headInk: WHITE, panel: c.bg, bar: WHITE, barInk: c.bg,
    logo: slug, art: row(pieces(slug, 5), slug === 'ethsrocks' ? 'rock' : 'px'), icon: collectionIcon(slug), name: c.name, url: `${HOST}/${slug}`,
  });
}
// Light frames take a dark logo.
CARDS.cryptophunksv67 = () => card({
  frame: '#67cdff', headInk: INK, panel: INK, bar: WHITE, barInk: INK,
  art: row(pieces('cryptophunksv67', 5)), icon: collectionIcon('cryptophunksv67'), name: 'QuantumPhunks', url: `${HOST}/cryptophunksv67`,
});
const P = COLLECTIONS.phunksmas;
Object.assign(CARDS, {
  home: () => card({
    frame: SITE_HEADER, headInk: WHITE, panel: LIME, bar: WHITE, barInk: PINK,
    art: row(ALL.map((s, i) => pieces(s, 7)[i]).filter(Boolean), 'sm'), icon: SITE_ICON, name: 'QuantumPhunks Market', url: HOST,
  }),
  auction: () => card({
    frame: HEADER.phunksmas, headInk: WHITE, panel: P.bg, bar: WHITE, barInk: P.accent,
    logo: 'phunksmas', art: row(pieces('phunksmas', 5)), icon: collectionIcon('phunksmas'), name: 'Auction House', url: `${HOST}/auction`,
  }),
  phupreme: () => card({
    frame: SITE_HEADER, headInk: WHITE, panel: WHITE, bar: LIME, barInk: INK,
    art: row(pieces('cryptophunksv67', 5, 3)), icon: asset('images/phupreme-badge.svg', 'image/svg+xml'), name: 'Phupreme', url: `${HOST}/phupreme`,
  }),
  'phleeca-bank': () => card({
    frame: SITE_HEADER, headInk: INK, panel: '#0b1f3a', bar: WHITE, barInk: '#0b1f3a',
    art: row(pieces('cryptophunksv67', 5, 7)), icon: SITE_ICON, name: 'Phleeca Bank', url: `${HOST}/phleeca-bank`,
  }),
  'phederal-reserve': () => card({
    frame: SITE_HEADER, headInk: INK, panel: '#0b1f3a', bar: WHITE, barInk: '#0b1f3a',
    art: row(pieces('cryptophunksv67', 5, 11)), icon: SITE_ICON, name: 'The Phederal Reserve', url: `${HOST}/phederal-reserve`,
  }),
  'shell-archive': () => card({
    frame: SITE_HEADER, headInk: INK, panel: '#2e9e3f', bar: WHITE, barInk: '#1d6b29',
    art: `<img class="big" src="${asset('images/shell-archive-turtle.gif', 'image/gif')}">`,
    icon: SITE_ICON, name: 'The Shell Archive', url: `${HOST}/shell-archive`,
  }),
  about: () => card({
    frame: SITE_HEADER, headInk: WHITE, panel: LIME, bar: WHITE, barInk: PINK,
    art: row(mix.slice(1).map(s => pieces(s, 1)[0]).filter(Boolean)), icon: SITE_ICON, name: 'About DystoLabz', url: `${HOST}/about`,
  }),
});

// Every card a page or collection points at must exist.
for (const p of PAGES) if (!CARDS[p.card]) { console.error(`no card for ${p.card}`); process.exit(1); }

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
