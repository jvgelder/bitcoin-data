"""Exercise the C ABI with Stage 154's checked-in BIP352 receiver fixture.

Python's independent affine point arithmetic is only a test oracle for public
keys and label setup; never use it for production private-key operations.
"""
import ctypes as c
import hashlib
import json
from pathlib import Path
import sys

P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
     0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)


def add(a, b):
    if a is None:
        return b
    if b is None:
        return a
    x, y = a
    u, v = b
    if x == u and (y + v) % P == 0:
        return None
    slope = ((3*x*x)*pow(2*y, -1, P) if a == b else (v-y)*pow(u-x, -1, P)) % P
    r = (slope*slope-x-u) % P
    return r, (slope*(x-r)-y) % P


def public_key(k):
    point, base = None, G
    assert 0 < k < N
    while k:
        if k & 1:
            point = add(point, base)
        base = add(base, base)
        k >>= 1
    x, y = point
    return bytes([2 + (y & 1)]) + x.to_bytes(32, 'big')


def tagged(tag, data):
    h = hashlib.sha256(tag.encode()).digest()
    return hashlib.sha256(h + h + data).digest()


lib = c.CDLL(str(Path(sys.argv[1]).resolve()))
ptr, size, u32 = c.c_void_p, c.c_size_t, c.c_uint32
for name, args, result in [
    ('create', [ptr, ptr, size, size, ptr], ptr),
    ('destroy', [ptr], None), ('clear', [ptr], None),
    ('prepare', [ptr, ptr, size], c.c_int),
    ('shared', [ptr, size, ptr], c.c_int),
    ('derive', [ptr, ptr, ptr, size, ptr], c.c_int),
    ('tweak', [ptr, size, u32, ptr], c.c_int),
]:
    fn = getattr(lib, 'sp_scan_' + name)
    fn.argtypes, fn.restype = args, result


def derive(ctx, row, counter, count):
    out = c.create_string_buffer(33*count)
    assert lib.sp_scan_derive(ctx, (u32*1)(row), (u32*1)(counter), 1, out)
    return [out.raw[i:i+33] for i in range(0, len(out), 33)]


fixture = json.loads((Path(__file__).parent / 'receive-vectors.json').read_text())
for case in fixture['cases']:
    scan = bytes.fromhex(case['keys']['scan_priv_key'])
    spend = int(case['keys']['spend_priv_key'], 16)
    # Stage 154 scans the base key, change label zero, and every configured label.
    labels = [0] + [int.from_bytes(tagged('BIP0352/Label', scan + m.to_bytes(4, 'big')), 'big')
                    for m in dict.fromkeys([0] + case['labels'])]
    points = b''.join(public_key((spend + m) % N) for m in labels)
    ctx = lib.sp_scan_create(scan, points, len(labels), 1, bytes([42])*32)
    assert ctx, case['name']
    try:
        assert lib.sp_scan_prepare(ctx, bytes.fromhex(case['scanPoint']), 1)
        shared = c.create_string_buffer(33)
        assert lib.sp_scan_shared(ctx, 0, shared)
        assert shared.raw.hex() == case['sharedSecret'], case['name']
        remaining = list(dict.fromkeys(case['outputs']))
        found = []
        for k in range(min(len(case['outputs']), 2323)):
            if not remaining:
                break
            keys = derive(ctx, 0, k, len(labels))
            matches = {key[1:].hex(): (key, m) for key, m in zip(keys, labels)}
            match = next((x for x in remaining if x in matches), None)
            if match is None:
                break
            key, m = matches[match]
            scalar = c.create_string_buffer(32)
            assert lib.sp_scan_tweak(ctx, 0, k, scalar)
            assert scalar.raw == tagged('BIP0352/SharedSecret', shared.raw + k.to_bytes(4, 'big'))
            tweak = (int.from_bytes(scalar.raw, 'big') + m) % N
            # Verify parity independently for all ordinary fixture matches.
            if 'expectedCount' not in case:
                assert public_key((spend + tweak) % N) == key
            found.append({'pub_key': match, 'priv_key_tweak': f'{tweak:064x}'})
            remaining.remove(match)
        if 'expectedCount' in case:
            assert len(found) == case['expectedCount'], case['name']
        else:
            assert sorted(found, key=lambda x: x['pub_key']) == sorted(case['expected'], key=lambda x: x['pub_key']), case['name']
    finally:
        lib.sp_scan_destroy(ctx)
print(f"PASS: {len(fixture['cases'])} BIP352 receiver fixture cases (including K_max)")

# Force an exceptional point at infinity: label = -(hash * G).
scan = (1).to_bytes(32, 'big')
tweak = public_key(7)
h = int.from_bytes(tagged('BIP0352/SharedSecret', tweak + bytes(4)), 'big')
ctx = lib.sp_scan_create(scan, public_key(N-h), 1, 2, bytes([42])*32)
assert ctx
try:
    assert lib.sp_scan_prepare(ctx, tweak + public_key(8), 2)
    output = c.create_string_buffer(66)
    assert not lib.sp_scan_derive(ctx, (u32*2)(0, 1), (u32*2)(0, 0), 2, output)
    assert output.raw == bytes(66)
    assert derive(ctx, 1, 0, 1)  # exceptional row need not poison other rows
    assert not lib.sp_scan_prepare(ctx, bytes(33), 1)
    assert not lib.sp_scan_derive(ctx, (u32*1)(1), (u32*1)(0), 1, output)
    assert lib.sp_scan_prepare(ctx, public_key(8), 1)
    assert derive(ctx, 0, 0, 1)
finally:
    lib.sp_scan_destroy(ctx)
print('PASS: infinity failure, output wiping, invalidation and recovery')

# Sparse native matches: independent SHA256 oracle, high bits, duplicate slots,
# reversed block-hash convention, multiple rows and labels, order and no hits.
lib.sp_scan_match.argtypes = [ptr, ptr, ptr, size, ptr, ptr, size, ptr]
lib.sp_scan_match.restype = u32
import struct
block_hash = bytes(range(32))[::-1]
label_n = 4
ctx = lib.sp_scan_create((N-1).to_bytes(32, 'big'), b''.join(public_key(i) for i in range(2, 6)), label_n, 3, bytes([42])*32)
assert ctx
try:
    assert lib.sp_scan_prepare(ctx, b''.join(public_key(i) for i in range(7, 10)), 3)
    rows = (u32*3)(2, 0, 1)
    counters = (u32*3)(1, 2322, 0)
    keys = c.create_string_buffer(3*label_n*33)
    assert lib.sp_scan_derive(ctx, rows, counters, 3, keys)
    chunks = [keys.raw[i:i+33] for i in range(0, len(keys), 33)]
    fps = [int.from_bytes(tagged('bitcoindata/light-truncated-output-hash/v1', block_hash + key[1:])[:4], 'big') for key in chunks]
    groups = [[fps[0], fps[0], fps[2]], [fps[5] ^ 1], [fps[11], fps[8], 0xffffffff, 0]]
    values = sum(groups, [])
    offsets = [0, 3, 4, len(values)]
    out = c.create_string_buffer(3*label_n*41)
    expected = [(i, f, key) for i, (f, key) in enumerate(zip(fps, chunks)) if f in groups[i//label_n]]
    n = lib.sp_scan_match(ctx, block_hash, keys, 3, (u32*4)(*offsets), (u32*len(values))(*values), len(values), out)
    assert n == len(expected)+1
    assert [struct.unpack('<II33s', out.raw[i*41:(i+1)*41]) for i in range(n-1)] == expected
    assert not lib.sp_scan_match(ctx, block_hash, keys, 3, (u32*4)(0, 9, 9, 9), (u32*9)(), 9, out)
    assert not lib.sp_scan_match(ctx, block_hash, keys, 3, (u32*4)(0, 3, 2, 8), (u32*8)(), 8, out)
    misses = [next(v for v in range(100) if v not in fps[i*label_n:(i+1)*label_n]) for i in range(3)]
    assert lib.sp_scan_match(ctx, block_hash, keys, 3, (u32*4)(0, 1, 2, 3), (u32*3)(*misses), 3, out) == 1
finally:
    lib.sp_scan_destroy(ctx)
print('PASS: native sparse fingerprint matches, collision/duplicate slot behavior, order, no matches and invalid ranges')
