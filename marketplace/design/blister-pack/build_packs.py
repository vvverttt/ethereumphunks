"""
Builds the blister-pack card for every collection from the Procreate layers in ./layers
(decoded from Missingphunk_2.procreate, mirrored back to the way the artwork reads).

Every green tone in the artwork is a fixed share of the card colour (shade 72%, window 59%,
outline 31%, slogan and barcode 39%), so each collection's pack is the same artwork with its own card
colour. The pink logo and badge stay pink; the "21+" takes the card colour.
The Phunk, the collection name and the type tag are drawn live by the grid on top.

    python marketplace/design/blister-pack/build_packs.py
writes marketplace/src/assets/pack/pack-<slug>.png (560x600, full resolution) and the EtherPhunks
Market logo (etherphunks-market.png, -white for red cards). The collection logo, its name, the
market logo and the type tag are drawn live by the grid (phunk-grid [pack]).
"""
import json
import os
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, '..', '..', 'src', 'assets', 'pack'))
CROP = (200, 190, 760, 790)            # the pack + its soft shadow on the 960 canvas
LIME = (191, 250, 1)                    # the artwork's card colour

CONFIG = os.path.join(HERE, 'pack-config.json')
SITE = os.path.normpath(os.path.join(HERE, '..', '..', 'src'))


def load_config():
    with open(CONFIG, encoding='utf-8') as f:
        return json.load(f)


PINK_LAYERS = {'19_From selection'}

# bottom to top: (layer file, share of the card colour, or None to keep its own colours, opacity)
STACK = [
    ('24_Color', .31, 1),               # soft drop shadow
    ('23_Color', 1.0, 1),               # card
    ('22_Shadow', .72, 1),              # card side shade
    ('21_Outline', .31, 1),             # card outline
    ('20_Layer 22', .39, 1),            # STAY PHUNKY.BE PHREE
    ('17_Layer 28', .39, 1),            # barcode
    ('13_Layer 7', 'window', 1),        # window (with its shade strip)
    ('16_Layer 29', .59, 1),            # tab under the hook (the tag sits on it)
    ('12_From selection', None, 1),     # blister frame
    ('11_Outline', None, 1),            # inner frame
    ('10_Shadow', None, .503),          # glare
    ('19_From selection', None, 1),     # pink badge
    ('18_Layer 25', 1.0, 1),            # 21+
]


def mix(c, f):
    return tuple(round(v * f) for v in c)


def tint(img, card, rule):
    px = img.load()
    w, h = img.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if not a:
                continue
            if rule == 'window':      # 113,147,3 -> 59%; the 138,180,0 strip -> 72%
                f = .72 if g > 165 else .59
            elif rule == 'icon':      # lime fill -> card, black stays, eye tone -> 50%
                if g > 200:
                    f = 1.0
                elif g < 20:
                    continue
                else:
                    f = .5
            else:
                f = rule
            px[x, y] = mix(card, f) + (a,)
    return img


def build(slug, card, white_badge):
    canvas = Image.new('RGBA', (CROP[2] - CROP[0], CROP[3] - CROP[1]), (0, 0, 0, 0))
    for name, rule, opacity in STACK:
        layer = Image.open(os.path.join(HERE, 'layers', name + '.png')).convert('RGBA').crop(CROP)
        if rule is not None:
            layer = tint(layer, card, rule)
        elif white_badge and name in PINK_LAYERS:
            layer = tint(layer, (255, 255, 255), 1.0)
        if opacity < 1:
            a = layer.getchannel('A').point(lambda v: round(v * opacity))
            layer.putalpha(a)
        canvas.alpha_composite(layer)
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f'pack-{slug}.png')
    write_if_changed(path, png_bytes(canvas))
    return path, os.path.getsize(path)


# the back of the card: just the printed cardboard (no window, plastic or badge), mirrored the way
# the hook reads from behind. The shadow stays under it.
BACK_STACK = [
    ('23_Color', 1.0),
    ('22_Shadow', .72),
    ('21_Outline', .31),
]


def build_back(slug, card):
    w, h = CROP[2] - CROP[0], CROP[3] - CROP[1]
    canvas = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    shadow = tint(Image.open(os.path.join(HERE, 'layers', '24_Color.png')).convert('RGBA').crop(CROP), card, .31)
    canvas.alpha_composite(shadow)
    face = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    for name, f in BACK_STACK:
        face.alpha_composite(tint(Image.open(os.path.join(HERE, 'layers', name + '.png')).convert('RGBA').crop(CROP), card, f))
    face = face.transpose(Image.FLIP_LEFT_RIGHT)
    # mirrored about the card itself (not the canvas), so it sits where the front does
    bx = face.getbbox()
    fb = Image.open(os.path.join(HERE, 'layers', '23_Color.png')).convert('RGBA').crop(CROP).getbbox()
    placed = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    placed.alpha_composite(face, (fb[0] - bx[0], 0))
    # keep only the cardboard: the bubble's outline ticks stuck out past the card's edges
    placed = placed.crop((fb[0], 0, fb[2] + 2, h))
    canvas.alpha_composite(placed, (fb[0], 0))
    path = os.path.join(OUT, f'pack-back-{slug}.png')
    write_if_changed(path, png_bytes(canvas))
    return path


def write_if_changed(path, data):
    """Only touch a file whose bytes change, so the dev server reloads once per real change
    instead of once per output file on every save."""
    if isinstance(data, str):
        data = data.encode('utf-8')
    if os.path.exists(path):
        with open(path, 'rb') as f:
            if f.read() == data:
                return False
    with open(path, 'wb') as f:
        f.write(data)
    return True


def png_bytes(img):
    import io
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def market_logo():
    logo = Image.new('RGBA', (960, 960), (0, 0, 0, 0))
    for name in ('07_Layer 40', '08_Layer 41', '09_Layer 43'):
        logo.alpha_composite(Image.open(os.path.join(HERE, 'layers', name + '.png')).convert('RGBA'))
    logo = logo.crop(logo.getbbox())
    write_if_changed(os.path.join(OUT, 'etherphunks-market.png'), png_bytes(logo))
    write_if_changed(os.path.join(OUT, 'etherphunks-market-white.png'), png_bytes(tint(logo.copy(), (255, 255, 255), 1.0)))
    print('market logo', logo.size)


def write_site(cfg):
    """The site half of the config: colours + positions (CSS) and the slug list (TS)."""
    L = cfg['layout']
    css = ['// GENERATED by marketplace/design/blister-pack (build_packs.py / the pack editor).',
           '// Edit with the editor (python design/blister-pack/editor/serve.py), not by hand.',
           ':root {']
    var = lambda k, v, u='%': css.append(f'  --pk-{k}: {v}{u};')
    var('logo-left', L['logo']['left']); var('logo-top', L['logo']['top']); var('logo-width', L['logo']['width'])
    var('title-left', L['title']['left']); var('title-top', L['title']['top']); var('title-line', L['title']['line'], '')
    for m in ('qp', 'ep'):
        for k in ('left', 'top', 'width', 'height'):
            var(f'{m}-{k}', L[m][k])
    var('tag-left', L['tag']['left']); var('tag-top', L['tag']['top']); var('tag-size', L['tag']['size'], 'cqw')
    # the art box is square on the 560x600 card: height follows width
    var('art-left', L['art']['left']); var('art-top', L['art']['top']); var('art-width', L['art']['width'])
    var('art-height', round(L['art']['width'] * 560 / 600, 3))
    r, g, b = cfg['packs']['default']['card']
    css.append(f'  --pack-card: rgb({r}, {g}, {b});')
    css.append('}')
    for slug, p in cfg['packs'].items():
        if slug == 'default':
            continue
        r, g, b = p['card']
        css.append(f":root[data-collection='{slug}'] {{ --pack-card: rgb({r}, {g}, {b}); }}")
    write_if_changed(os.path.join(SITE, 'scss', 'base', '_pack.scss'), '\n'.join(css) + '\n')

    slugs = [s for s in cfg['packs'] if s != 'default']
    white = [s for s, p in cfg['packs'].items() if p.get('whiteBadge')]
    ts = ('// GENERATED by marketplace/design/blister-pack (build_packs.py / the pack editor). Do not edit.\n'
          f'export const PACK_SLUGS: ReadonlySet<string> = new Set({json.dumps(slugs)});\n'
          f'export const PACK_WHITE_BADGE: ReadonlySet<string> = new Set({json.dumps(white)});\n'
          f"export const PACK_TITLE = {{ max: {L['title']['max']}, fit: {L['title']['fit']} }};\n")
    write_if_changed(os.path.join(SITE, 'app', 'components', 'phunk-grid', 'pack-config.ts'), ts)


def build_all():
    cfg = load_config()
    market_logo()
    out = []
    for slug, p in cfg['packs'].items():
        path, n = build(slug, tuple(p['card']), p.get('whiteBadge', False))
        build_back(slug, tuple(p['card']))
        out.append((slug, n))
    write_site(cfg)
    return out


if __name__ == '__main__':
    for slug, n in build_all():
        print(f'{slug:18} {n:6} B')
