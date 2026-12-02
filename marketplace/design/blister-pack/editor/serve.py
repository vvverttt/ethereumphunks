"""
Local pack editor for the For sale blister packs.

    python marketplace/design/blister-pack/editor/serve.py
    -> http://127.0.0.1:8791

Drag and resize the logo, name, market logo, type tag and the item on a live pack, set each
collection's card colour, then Save: it writes ../pack-config.json and runs build_packs.py, which
re-renders src/assets/pack/*.png and writes src/scss/base/_pack.scss + phunk-grid/pack-config.ts.
The dev site (localhost:9000) reloads on its own. Listens on 127.0.0.1 only.
"""
import json
import mimetypes
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PACK = os.path.dirname(HERE)
ASSETS = os.path.normpath(os.path.join(PACK, '..', '..', 'src', 'assets'))
sys.path.insert(0, PACK)
import build_packs  # noqa: E402

PORT = 8791
LAYOUT_KEYS = {
    'logo': ('left', 'top', 'width'),
    'title': ('left', 'top', 'max', 'fit', 'line'),
    'qp': ('left', 'top', 'width', 'height'),
    'ep': ('left', 'top', 'width', 'height'),
    'tag': ('left', 'top', 'size'),
    'art': ('left', 'top', 'width'),
}


def clean_config(cfg):
    """Only numbers and known keys get written; anything else is refused."""
    out = {'packs': {}, 'layout': {}}
    packs = cfg.get('packs') or {}
    if 'default' not in packs:
        raise ValueError('packs.default missing')
    for slug, p in packs.items():
        if not isinstance(slug, str) or not slug.replace('-', '').isalnum() or len(slug) > 40:
            raise ValueError(f'bad slug {slug!r}')
        card = [int(v) for v in p['card']]
        if len(card) != 3 or any(v < 0 or v > 255 for v in card):
            raise ValueError(f'bad colour for {slug}')
        out['packs'][slug] = {'card': card, 'whiteBadge': bool(p.get('whiteBadge'))}
    lay = cfg.get('layout') or {}
    for part, keys in LAYOUT_KEYS.items():
        out['layout'][part] = {}
        for k in keys:
            v = float(lay[part][k])
            if not (-50 <= v <= 150):
                raise ValueError(f'{part}.{k} out of range')
            out['layout'][part][k] = round(v, 3)
    return out


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype='application/json'):
        data = body if isinstance(body, bytes) else body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def _file(self, base, rel):
        path = os.path.normpath(os.path.join(base, rel))
        if not path.startswith(base) or not os.path.isfile(path):
            return self._send(404, '{"error":"not found"}')
        with open(path, 'rb') as f:
            self._send(200, f.read(), mimetypes.guess_type(path)[0] or 'application/octet-stream')

    def do_GET(self):
        p = self.path.split('?')[0]
        if p in ('/', '/index.html'):
            return self._file(HERE, 'index.html')
        if p == '/collections.json':
            return self._file(HERE, 'collections.json')
        if p == '/config':
            return self._file(PACK, 'pack-config.json')
        if p == '/stack':
            return self._send(200, json.dumps({
                'crop': build_packs.CROP, 'stack': build_packs.STACK, 'pinkLayers': sorted(build_packs.PINK_LAYERS)}))
        if p.startswith('/layers/'):
            return self._file(os.path.join(PACK, 'layers'), p[len('/layers/'):].replace('%20', ' '))
        if p.startswith('/assets/'):
            return self._file(ASSETS, p[len('/assets/'):])
        self._send(404, '{"error":"not found"}')

    def do_POST(self):
        if self.path != '/save':
            return self._send(404, '{"error":"not found"}')
        try:
            n = int(self.headers.get('Content-Length') or 0)
            if n > 100_000:
                raise ValueError('too large')
            cfg = clean_config(json.loads(self.rfile.read(n)))
            with open(build_packs.CONFIG, 'w', encoding='utf-8') as f:
                json.dump(cfg, f, indent=2)
            built = build_packs.build_all()
            self._send(200, json.dumps({'ok': True, 'built': built}))
        except Exception as e:  # report it in the page
            self._send(400, json.dumps({'ok': False, 'error': str(e)}))

    def log_message(self, fmt, *args):
        if self.command == 'POST':
            sys.stderr.write('%s\n' % (fmt % args))


if __name__ == '__main__':
    print(f'Pack editor on http://127.0.0.1:{PORT}  (Ctrl+C to stop)')
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
