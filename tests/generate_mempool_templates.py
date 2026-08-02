#!/usr/bin/env python3
"""Independent packed mempool fixture using the Cap'n Proto CLI and hashlib."""
import argparse
import hashlib
import json
from pathlib import Path
import struct
import subprocess

ROOT = Path(__file__).resolve().parents[1]
G = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
G2 = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
TAG = hashlib.sha256(b'bitcoindata/mempool-output/v1').digest()
TIP = bytes(range(32))
SPENT = [0, 3, 71, 0xffffffff]


def elias_delta(ids):
    previous = -1
    bits = ''
    for tid in ids:
        value = f'{tid - previous:b}'
        length = f'{len(value):b}'
        bits += '0' * (len(length) - 1) + length + value[1:]
        previous = tid
    bits += '0' * (-len(bits) % 8)
    return bytes(int(bits[i:i+8], 2) for i in range(0, len(bits), 8))


def make_group(point, amounts):
    return {'scanPoint': point, 'outputs': [
        {'fingerprint': hashlib.sha256(TAG + TAG + bytes.fromhex(point) + bytes.fromhex(G if i % 2 == 0 else G2)).hexdigest()[:32],
         'valueSat': value} for i, value in enumerate(amounts)]}


def data(value):
    return '0x"' + value.hex() + '"'


def packed(**fields):
    text = '(' + ', '.join(f'{key} = {value}' for key, value in fields.items()) + ')'
    return subprocess.run(['capnp', 'encode', '-p', str(ROOT / 'server/schema/light.capnp'), 'MempoolLightBlock'],
                          input=text.encode(), check=True, stdout=subprocess.PIPE).stdout


def fixtures():
    groups = [make_group('02' + G, [1000]), make_group('03' + G, [2, 3]), make_group('02' + G2, [4, 5, 6, 2_100_000_000_000_000 - 15])]
    outputs = [output for group in groups for output in group['outputs']]
    fields = dict(tipHash=data(TIP), outputCount=len(outputs),
                  truncatedOutputHashes=data(b''.join(bytes.fromhex(output['fingerprint']) for output in outputs)),
                  amounts=data(b''.join(struct.pack('<Q', output['valueSat']) for output in outputs)),
                  spentTidCount=len(SPENT), spentTids=data(elias_delta(SPENT)),
                  oneOutputTweaks=1, twoOutputTweaks=1, threeOutputTweaks=0,
                  tweakOutputCounts=data(struct.pack('<HH', 4, 1)),
                  tweaks=data(b''.join(bytes.fromhex(group['scanPoint'][2:]) for group in groups)),
                  tweakParity=data(b'\x40'))
    expected = {'rpcTipHash': TIP[::-1].hex(), 'groups': groups, 'pendingSpentIds': SPENT,
                'candidateScript': '5120' + G}
    yield 'mempool-packed.json', (json.dumps(expected, indent=2) + '\n').encode()
    yield 'mempool-packed.capnp', packed(**fields)
    yield 'mempool-empty.capnp', packed(tipHash=data(TIP))
    for name, changes in {
        'bad-parity': {'tweakParity': data(b'\x41')},
        'bad-amount': {'amounts': data(struct.pack('<Q', 2_100_000_000_000_001) + b'\0' * (8 * 6))},
        'bad-count': {'outputCount': 8},
        'bad-hash-column': {'truncatedOutputHashes': data(b'\0' * 16)},
        'bad-spends': {'spentTids': data(b'\x80')},
        'bad-directory': {'tweakOutputCounts': data(struct.pack('<HH', 3, 1))},
        'bad-tip': {'tipHash': data(b'\x00')},
        'bad-point': {'tweaks': data(b'\xff' * 96)},
    }.items():
        yield f'mempool-{name}.capnp', packed(**(fields | changes))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    for name, content in fixtures():
        path = ROOT / 'tests/fixtures' / name
        if args.check:
            if path.read_bytes() != content:
                raise SystemExit(f'fixture differs: {name}')
        else:
            path.write_bytes(content)
    print('Packed mempool fixtures match the independent generator' if args.check else 'Generated packed mempool fixtures')


if __name__ == '__main__':
    main()
