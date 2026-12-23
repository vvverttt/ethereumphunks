# Build the home page's map of every collection together: the per-collection maps
# (build-collection-maps.py, build-v67-map.py) joined into one image, piece after piece in
# collection order, each piece on its own collection's tile colour so you can see where one
# collection ends and the next begins. Nothing is downloaded: it reads src/assets/maps.
#   src/assets/maps/all.webp   24px tiles, COLS wide
#   src/assets/maps/all.json   {"cols", "rows", "parts": [{"n", "links": [...]} | {"n", "contract"}]}
#   in map order: a part lists its pieces' pages, or (v67, 10,000 of them) names the contract and
#   the page is /details/<contract>/<n> for its n-th piece
# Re-run after build-collection-maps.py / build-v67-map.py (e.g. after onboarding pieces).
#   python scripts/build-all-map.py src/assets/maps
import json, sys
from PIL import Image

MAPS = sys.argv[1] if len(sys.argv) > 1 else 'src/assets/maps'
COLS = 100
T = 24
V67 = '0x67B850C3C8790cc7ec76261b65fde60eFb6F1fe3'   # ERC721C_CONTRACTS.cryptophunksv67 (its map has no links)
# collection order on the map (by number: EthsRocks -105..0, QuantumPhunks 1-10,000, then 10,000+), and the tile colour each one shows its pieces on (the site's --phunk-bg)
ORDER = ['ethsrocks', 'cryptophunksv67', 'missing-phunks', 'dysto-phunks', 'phikings', 'phunklloween', 'phunksmas']   # number order, as the site lists them
LIME = (195, 255, 0)
BG = {'cryptophunksv67': (103, 205, 255), 'phunksmas': (99, 133, 150)}

pieces = []   # tile images, in map order
parts = []
for slug in ORDER:
    j = json.load(open(f'{MAPS}/{slug}.json'))
    im = Image.open(f'{MAPS}/{slug}.webp').convert('RGBA')
    t = j.get('tile', T) if j.get('smooth') else T
    n = len(j['links']) if j.get('links') else len(j['shas']) // 8
    bg = BG.get(slug, LIME)
    for k in range(n):
        c, r = k % j['cols'], k // j['cols']
        cell = im.crop((c * t, r * t, c * t + t, r * t + t))
        if t != T: cell = cell.resize((T, T), Image.LANCZOS)   # painted rocks: shrink smoothly
        tile = Image.new('RGBA', (T, T), bg + (255,))
        tile.alpha_composite(cell)
        pieces.append(tile)
    parts.append({'n': n, 'links': j['links']} if j.get('links') else {'n': n, 'contract': V67})
    print(f'{slug}: {n}')

rows = -(-len(pieces) // COLS)
out = Image.new('RGBA', (COLS * T, rows * T), (0, 0, 0, 0))
for k, tile in enumerate(pieces):
    out.alpha_composite(tile, ((k % COLS) * T, (k // COLS) * T))
out.save(f'{MAPS}/all.webp', lossless=True, method=6)
json.dump({'cols': COLS, 'rows': rows, 'parts': parts}, open(f'{MAPS}/all.json', 'w'), separators=(',', ':'))
print(f'all: {len(pieces)} pieces, {COLS}x{rows}')
