"""Independent hashlib oracle for current salted lookup hashes and row bytes."""
import argparse
import hashlib
import json
from pathlib import Path


def corpus():
    cases = []
    for name, tag in [("outpoint", b"bitcoindata/outpoint-index-key/v1"),
                      ("reuse", b"bitcoindata/reuse-index-key/v1")]:
        tag_hash = hashlib.sha256(tag).digest()
        for salt in [bytes(32), bytes(range(32)), bytes([255]) * 32]:
            payload = bytes(reversed(range(32)))
            for vout in ([0, 0x01020304, 0xffffffff] if name == "outpoint" else [None]):
                fields = [payload] + ([] if vout is None else [vout.to_bytes(4, "big")])
                digest = hashlib.sha256(tag_hash + tag_hash + salt + b"".join(fields)).digest()
                # Current persisted values: tID (u32 BE) or first-seen height (u24 BE).
                row = ((42).to_bytes(4, "big") if name == "outpoint"
                       else (1008).to_bytes(3, "big"))
                cases.append(dict(domain=name, salt=salt.hex(), fields=[f.hex() for f in fields],
                                  digest=digest.hex(), key=digest[:16].hex(),
                                  row=row.hex()))
    return dict(cases=cases)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    target = Path(__file__).parent / "fixtures/salted-hash-v1.json"
    expected = json.dumps(corpus(), indent=2) + "\n"
    if args.check:
        if target.read_text() != expected:
            raise SystemExit("salted hash fixture differs")
        print("12 independent salted digest/key/row vectors verified")
    else:
        target.write_text(expected)
