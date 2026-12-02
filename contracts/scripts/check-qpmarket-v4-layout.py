"""Slot-by-slot layout check: LIVE QP market V2 (gap 38) -> V4.

OZ validateUpgrade refuses the V3/V4 pattern (gap shrunk in V2, vars appended in the child
contracts) even though no slot moves, so this compares the compiler's storage layouts directly:
every live variable must keep its exact slot/offset/type, and everything new must sit inside the
live __gap. Run from contracts/:  python scripts/check-qpmarket-v4-layout.py
"""
import json, subprocess, sys

def layout(target):
    out = subprocess.run(['forge', 'inspect', target, 'storageLayout', '--json'],
                         capture_output=True, text=True, check=True).stdout
    d = json.loads(out)
    norm = lambda t: d['types'][t]['label'].replace('QuantumPhunksMarketMultiV2Live', 'QuantumPhunksMarketMultiV2')
    return [(int(x['slot']), x['offset'], x['label'], norm(x['type'])) for x in d['storage']]

live = layout('contracts/test-helpers/QuantumPhunksMarketMultiV2Live.sol:QuantumPhunksMarketMultiV2Live')
v4 = layout('contracts/QuantumPhunksMarketMultiV4.sol:QuantumPhunksMarketMultiV4')
new = {l: (s, o, t) for s, o, l, t in v4}
bad = [l for s, o, l, t in live if l != '__gap' and new.get(l) != (s, o, t)]
gap = next(x for x in live if x[2] == '__gap')
lo, hi = gap[0], gap[0] + int(gap[3].split('[')[1].rstrip(']')) - 1
added = [(s, l) for s, o, l, t in v4 if l not in {x[2] for x in live} or l == '__gap']
outside = [(s, l) for s, l in added if not lo <= s <= hi]
print(f'live __gap: slots {lo}..{hi}')
for s, l in added: print(f'  new/gap {s:>3} {l}')
if bad or outside:
    print('FAIL', bad, outside); sys.exit(1)
print('[OK] every live variable keeps its slot; all new storage is inside the live gap')
