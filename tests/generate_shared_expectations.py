"""Independent semantic/bit-code oracle; stdlib only. Does not call Rust or TS.

Candidate retention and complete spent-ID expectations are declared below.
Rust emits the packed Cap'n Proto files only after matching this oracle.
"""
from pathlib import Path
import argparse
import hashlib
import json
import math

ROOT = Path(__file__).resolve().parent / 'fixtures/shared-v1'
X = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'

def pack(bits):
    bits += '0' * (-len(bits) % 8)
    return bytes(int(bits[i:i+8], 2) for i in range(0, len(bits), 8)).hex()

def spent(ids):
    previous = -1
    stream = ''
    for tid in ids:
        value = tid - previous
        body = f'{value:b}'
        width = f'{len(body):b}'
        stream += '0' * (len(width)-1) + width + body[1:]
        previous = tid
    return pack(stream)

def key(n):
    return f'{n:02x}' * 32

def output(tid, n, reuse=False, height=None, key_path=False):
    return dict(tid=tid, key=key(n), reuse=reuse, spent_height=height, key_path=key_path)

groups = [
    dict(tweak='02'+X, outputs=[output(100,1), output(102,2,height=101,key_path=True)]),
    dict(tweak='03'+X, outputs=[output(103,3,height=101)]),
    dict(tweak='03'+X, outputs=[output(105,1,height=101,key_path=True), output(106,4,height=101,key_path=True)]),
    dict(tweak='02'+X, outputs=[output(108,5,reuse=True)]),
    dict(tweak='02'+X, outputs=[output(110,6,reuse=True), output(111,7,height=101,key_path=True)]),
    dict(tweak='03'+X, outputs=[output(112,8,height=101), output(113,9)]),
    dict(tweak='03'+X, outputs=[output(115,10,height=102)]),
]
# Nine additional single-output groups exercise both sides of a parity-byte boundary.
groups += [dict(tweak=('02' if i % 2 == 0 else '03')+X,
                outputs=[output(116+i,1)]) for i in range(9)]
for group in groups:
    group["outputs"] = [o for o in group["outputs"] if not o["reuse"]]
spend_ids = [102,103,105,106,111,112]
creation = dict(height=100, block_hash_internal=bytes(range(32)).hex(),
                previous_block_hash_internal=bytes(range(32,64)).hex(),
                first_tid=100, p2tr_output_count=32, raw_block_bytes=1234,
                groups=groups, spends=[])
flat = [o for g in groups for o in g['outputs']]
spending = dict(height=101, block_hash_internal=bytes(range(64,96)).hex(),
                previous_block_hash_internal=creation['block_hash_internal'],
                first_tid=132, p2tr_output_count=0, raw_block_bytes=100,
                groups=[], spends=[dict(tid=tid, creation_height=100,
                    creation_output_index=next(i for i,o in enumerate(flat) if o['tid']==tid)) for tid in spend_ids])

# Explicit group decisions; the expected() oracle removes proven ineligible members.
kept = {
    'baseline': [0,2,4,5,6,*range(7,16)],
    'reuse': [0,2,4,5,6,*range(7,16)],
    'cut': [0,5,6,*range(7,16)],
    'combined': [0,5,6,*range(7,16)],
}

def expected(block, retained, ids, profile="baseline", snapshot=101):
    selected = []
    for i in retained:
        group = block['groups'][i]
        outputs = [o for o in group['outputs'] if not
            (o['spent_height'] is not None and o['spent_height'] <= snapshot and not o['key_path'])
            and not (profile in ['reuse','combined'] and o['reuse'])]
        if outputs: selected.append(dict(tweak=group['tweak'],outputs=outputs))
    selected.sort(key=lambda g:len(g['outputs']))
    keys = [o['key'] for g in selected for o in g['outputs']]
    width = 32  # Fixed wire fingerprint width, including empty blocks.
    tag = hashlib.sha256(b'bitcoindata/light-truncated-output-hash/v1').digest()
    digests = [hashlib.sha256(tag+tag+bytes.fromhex(block['block_hash_internal'])+bytes.fromhex(k)).digest() for k in keys]
    bitstrings = [''.join(f'{b:08b}' for b in digest)[:width] for digest in digests]
    return dict(height=block['height'], block_hash=bytes.fromhex(block['block_hash_internal'])[::-1].hex(),
                previous_block_hash=bytes.fromhex(block['previous_block_hash_internal'])[::-1].hex(),
                first_tid=block['first_tid'], p2tr_output_count=block['p2tr_output_count'],
                tweaks=[dict(output_count=len(g['outputs']), tweak=g['tweak']) for g in selected],
                fingerprint_bits=width, fingerprint_hex=pack(''.join(bitstrings)),
                fingerprints=[f'{int(bits,2):x}' for bits in bitstrings],
                output_offsets=[o["tid"]-block["first_tid"] for g in selected for o in g["outputs"]],
                spent_ids=ids, spent_hex=spent(ids))

cases = []
for name in kept:
    case = dict(name=f'{name}-fingerprints', full_output_keys=False,
                reuse=name in ['reuse','combined'], cut=name in ['cut','combined'],
                snapshot=101, cut_start=100,
                blocks=[expected(creation,kept[name],[],name), expected(spending,[],spend_ids)])
    cases.append(case)
cases.append(dict(name='baseline-before-spends',full_output_keys=False,reuse=False,cut=False,
                  snapshot=100,cut_start=100,
                  blocks=[expected(creation,list(range(16)),[],"baseline",100)]))

codec_spends = [[],[0],[0,99,102],[0,1,127,128,65535,4294967295],[4294967295]]
codec_hashes = []
for width in [0,1,9,32,65,255]:
    keys = [key(1),key(2),key(1)]
    tag = hashlib.sha256(b'bitcoindata/light-truncated-output-hash/v1').digest()
    bitstrings = [''.join(f'{b:08b}' for b in hashlib.sha256(tag+tag+bytes.fromhex(creation['block_hash_internal'])+bytes.fromhex(k)).digest())[:width] for k in keys] if width else []
    codec_hashes.append(dict(width=width,keys=keys,hex=pack(''.join(bitstrings)),values=[f'{int(bits,2):x}' for bits in bitstrings]))
manifest = dict(blocks=[creation,spending], cases=cases,
    spent_vectors=[dict(ids=ids,hex=spent(ids)) for ids in codec_spends],
    fingerprint_vectors=codec_hashes,
    invalid_spent_vectors=[dict(hex='81',count=1,error='padding'),dict(hex='8000',count=1,error='length'),dict(hex='',count=1,error='truncated'),dict(hex='042000000010',count=2,error='overflow')],
    invalid_fingerprint_vectors=[dict(hex='a1',width=3,count=2,error='padding'),dict(hex='',width=9,count=1,error='length')])
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--check', action='store_true', help='Check committed expectations without changing files')
args = parser.parse_args()
serialized = (json.dumps(manifest,indent=2)+'\n').encode()
if args.check:
    if (ROOT/'expectations.json').read_bytes() != serialized:
        raise SystemExit('Shared expectations differ; regenerate and review the diff')
    print(f'Independent expectations match: {len(cases)} policy/snapshot cases')
else:
    ROOT.mkdir(parents=True,exist_ok=True)
    (ROOT/'expectations.json').write_bytes(serialized)
    print(f'Wrote independent expectations: {len(cases)} policy/snapshot cases')
