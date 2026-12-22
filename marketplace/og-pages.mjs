// Link-preview metadata for every page someone is likely to share.
//
// X, Discord, Telegram and the rest never run the app's JavaScript: they read the <head> of
// whatever HTML the URL returns and stop there. The site is a single-page app, so without this
// every URL answers with the same index.html and the same homepage card. prerender-meta.mjs
// writes one copy of index.html per route below, each with that page's own title, description
// and card image, and make-og-cards.mjs draws the cards into src/assets/og/.
//
// Card images are always served from quantumphunks.com (Cloudflare Pages), even in the
// eth.limo build: X's card fetcher regularly fails to pull images through the eth.limo IPFS
// gateway and falls back to a grey placeholder, while the same file from Cloudflare loads.

export const SITE_URL = 'https://quantumphunks.eth.limo';
export const CARD_HOST = 'https://quantumphunks.com';
export const SITE_NAME = 'QuantumPhunks Market';

// Collections shown on the site, in their themes (mirrors :root[data-collection] in main.scss).
// Quantum Missing / Quantum Dysto are left out on purpose: those slugs are never listed.
export const COLLECTIONS = {
  'cryptophunksv67': {
    name: 'QuantumPhunks', bg: '#0c141a', accent: '#67cdff', tile: '#67cdff',
    desc: '10,000 on-chain ERC-721 characters on Ethereum: the punk format carried over onto animals, with hundreds of hand-made one-of-ones.',
  },
  'missing-phunks': {
    name: 'Missing Phunks', bg: '#1c2a33', accent: '#638596', tile: '#638596',
    desc: 'Handcrafted Missing Phunks by DystoLabz: new Aliens, Ape Zombies and Phunks filling the gaps in the original run. Buy, sell and bid.',
  },
  'dysto-phunks': {
    name: 'DystoPhunks', bg: '#0d1a12', accent: '#109a3e', tile: '#109a3e',
    desc: 'DystoPhunks by DystoLabz: a neon-green dystopian follow-up to Missing Phunks. Buy, sell and bid.',
  },
  'ethsrocks': {
    name: 'EthsRocks', bg: '#4a0d14', accent: '#ff3355', tile: '#ff3355',
    desc: 'EthsRocks by DystoLabz, the first collection brought to the QuantumPhunks auction house and market.',
  },
  'phikings': {
    name: 'Phikings', bg: '#5c4400', accent: '#e0a526', tile: '#967000',
    desc: 'Phikings (Phunks + Vikings) by DystoLabz: Norse gods, giants and saga heroes, every one a true 1/1.',
  },
  'phunklloween': {
    name: 'Phunklloween', bg: '#4500b0', accent: '#ff8c1a', tile: '#ff8c1a',
    desc: 'Phunklloween by DystoLabz: slashers, vampires, witches, ghosts and monsters as on-chain 1/1s.',
  },
  'phunksmas': {
    name: 'Phunkmas', bg: '#167a3e', accent: '#ff283c', tile: '#638596',
    desc: 'Phunkmas by DystoLabz: 67 on-chain Christmas one-of-ones, auctioned one after another.',
  },
};

// Stand-alone pages. `card` names the PNG in src/assets/og/.
export const PAGES = [
  {
    path: 'auction', card: 'auction', title: 'Auction House',
    desc: 'Live auctions on QuantumPhunks Market: Phunkmas, 67 on-chain Christmas one-of-ones by DystoLabz. Bid now.',
  },
  {
    path: 'phupreme', card: 'phupreme', title: 'Phupreme',
    desc: 'Phupreme: the QuantumPhunks mint drop. Coming soon on QuantumPhunks Market.',
  },
  {
    path: 'phleeca-bank', card: 'phleeca-bank', title: 'Phleeca Bank',
    desc: 'Phleeca Bank: check your QuantumPhunks holdings at the ATM.',
  },
  {
    path: 'phederal-reserve', card: 'phederal-reserve', title: 'The Phederal Reserve',
    desc: 'The Phederal Reserve: live holder stats for every QuantumPhunks collection.',
  },
  {
    path: 'shell-archive', card: 'shell-archive', title: 'The Shell Archive',
    desc: 'The Shell Archive: the punk collections and references studied while making QuantumPhunks.',
  },
  {
    path: 'about', card: 'about', title: 'About DystoLabz',
    desc: 'Who we are: DystoLabz, the makers of QuantumPhunks, Missing Phunks, DystoPhunks, Phikings, Phunklloween and Phunkmas.',
  },
  {
    path: 'owners', card: 'home', title: 'Owners',
    desc: 'Every QuantumPhunks Market holder, ranked.',
  },
];

// Sub-pages of a collection that share the collection's card.
const COLLECTION_SUBPAGES = [
  ['', ''],
  ['sales', 'Sales'],
  ['owners', 'Owners'],
  ['attributes', 'Attributes'],
  ['market/listings', 'For sale'],
  ['market/bids', 'Bids'],
  ['market/all', 'All'],
  ['market/activity', 'Activity'],
];

/** Every route that gets its own HTML, as { path, card, title, desc }. */
export function allRoutes() {
  const routes = PAGES.map(p => ({ ...p, title: `${p.title} · ${SITE_NAME}` }));
  for (const [slug, c] of Object.entries(COLLECTIONS)) {
    for (const [sub, label] of COLLECTION_SUBPAGES) {
      const title = `${label ? `${c.name} ${label}` : c.name} · ${SITE_NAME}`;
      for (const prefix of ['', 'curated/']) {
        // /curated/:slug has no sales/owners/attributes routes, only the market views.
        if (prefix && sub && !sub.startsWith('market/')) continue;
        routes.push({ path: `${prefix}${slug}${sub ? `/${sub}` : ''}`, card: slug, title, desc: c.desc });
      }
    }
  }
  return routes;
}
