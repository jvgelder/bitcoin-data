"""Independent SHA256/bit-code pruning expectations; the JS writer owns wire bytes."""
import argparse
import hashlib
import json
from pathlib import Path

BASE = Path(__file__).resolve().parent / 'fixtures/pruning-safety'
POLICIES = ('baseline', 'reuse', 'cut', 'combined')
COUNTEREXAMPLES = (
    ('drop-k0', [0, 2, 3], 3),
    ('drop-vout-prefix', [1, 2, 3], 3),
    ('drop-vout-suffix', [0, 1, 2], 3),
    ('keep-count-missing-hash', [0, 2, 3], 4),
)


def pack(bits):
    bits += '0' * (-len(bits) % 8)
    return bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits), 8)).hex()


def spent(ids):
    stream = ''
    previous = -1
    for tid in ids:
        body = f'{tid - previous:b}'
        width = f'{len(body):b}'
        stream += '0' * (len(width) - 1) + width + body[1:]
        previous = tid
    return pack(stream)


def expected(block, keys, point, count, ids):
    width = 32
    tag = hashlib.sha256(b'bitcoindata/light-truncated-output-hash/v1').digest()
    block_hash = bytes.fromhex(block['block_hash'])[::-1]
    bits = [
        ''.join(f'{b:08b}' for b in hashlib.sha256(
            tag + tag + block_hash + bytes.fromhex(key)
        ).digest())[:width]
        for key in keys
    ]
    return dict(
        height=block['height'], block_hash=block['block_hash'],
        previous_block_hash=block['previous_block_hash'], first_tid=block['first_tid'],
        p2tr_output_count=block['p2tr_output_count'],
        tweaks=[dict(output_count=count, tweak=point)] if count else [],
        fingerprint_bits=width, fingerprint_hex=pack(''.join(bits)),
        fingerprints=[f'{int(bit, 2):x}' for bit in bits],
        spent_ids=ids, spent_hex=spent(ids),
    )


def measurements(case):
    lengths = [
        (BASE / f'{case["name"]}-{block["height"]}.capnp').stat().st_size
        for block in case['blocks']
    ]
    range_bytes = (BASE / (case['name'] + '.range')).stat().st_size
    if range_bytes != 8 + 4 * len(lengths) + sum(lengths):
        raise SystemExit('Pruning frame length differs: ' + case['name'])
    return dict(name=case['name'], creation_bytes=lengths[0],
                total_light_bytes=sum(lengths), range_bytes=range_bytes)


def build_cases(source, keys, point):
    cases = []
    # Only the unrelated decoy is a later reuse. The genuine spent k=0
    # remains to connect live k=1 and k=2, independently of wallet policy.
    for scenario in source['scenarios']:
        for full_output_keys in (False, True):
            variant = "full-keys" if full_output_keys else "fingerprints"
            for policy in POLICIES:
                case = dict(
                    name=f'{scenario["name"]}-{policy}-{variant}',
                    scenario=scenario['name'], full_output_keys=full_output_keys,
                    reuse=policy in ('reuse', 'combined'), cut=policy in ('cut', 'combined'),
                    snapshot=scenario['blocks'][-1]['height'],
                    cut_start=scenario['blocks'][0]['height'], blocks=[],
                )
                for i, block in enumerate(scenario['blocks']):
                    ids = [scenario['expected_spent_tid']] if i == len(scenario['blocks']) - 1 else []
                    retained = [key for j, key in enumerate(keys) if j != 2] if i == 0 else []
                    result = expected(block, retained, point, len(retained), ids)
                    result['output_offsets'] = [j + 1 for j in range(4) if j != 2] if i == 0 else []
                    result['full_output_keys_hex'] = ''.join(retained) if full_output_keys else ''
                    case['blocks'].append(result)
                cases.append(case)
    return cases


def build_counterexamples(source, keys, point, check):
    cases = []
    block = source['scenarios'][0]['blocks'][0]
    for name, retained, count in COUNTEREXAMPLES:
        result = expected(block, [keys[i] for i in retained], point, count, [])
        result['output_offsets'] = [i + 1 for i in retained]
        filename = f'unsafe-{name}-fingerprints.capnp'
        cases.append(dict(
            name=name, file=filename,
            removed_vouts=[i for i in range(4) if i not in retained],
            decoder_rejects=name == 'keep-count-missing-hash', expected_owned_outputs=0,
            packed_bytes=(BASE / filename).stat().st_size if check else 0,
            block=result,
        ))
    return cases


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    source = json.loads((BASE / 'inputs.json').read_text())
    keys = [script[4:] for script in source['scripts']]
    point = source['scan_point']
    cases = build_cases(source, keys, point)
    counterexamples = build_counterexamples(source, keys, point, args.check)
    oracle = dict(
        cases=cases, counterexamples=counterexamples,
        measurements=[measurements(case) for case in cases] if args.check else [],
        note='Complete groups are the supported baseline. Unsafe payloads are negative test fixtures, never a supported protocol/profile. Synthetic bodies; no mainnet prediction.',
    )
    path = BASE / 'expectations.json'
    payload = (json.dumps(oracle, indent=2) + '\n').encode()
    if args.check:
        if path.read_bytes() != payload:
            raise SystemExit('Pruning expectations differ')
        print(f'{len(cases)} independent pruning cases and {len(counterexamples)} counterexamples checked')
    else:
        path.write_bytes(payload)
        print('Pruning semantics written; regenerate packed bytes and measurement fields using the canonical client fixture generator')


if __name__ == '__main__':
    main()
