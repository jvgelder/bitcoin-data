"""Independent canonical tID bitmap page oracle (stdlib only)."""
import argparse
import json
from pathlib import Path

OUT = Path(__file__).resolve().parent / "fixtures/spentness/expectations.json"
NEXT_TID = 139
KEY_SPENDS = [0, 2, 8, 63, 65, 128, 138]
SCRIPT_SPENDS = [1, 7, 64, 127, 137]

def page(start, max_bytes):
    count = min(NEXT_TID - start, max_bytes * 8)
    spent = set(KEY_SPENDS + SCRIPT_SPENDS)
    bits = bytearray((count + 7) // 8)
    for i in range(count):
        if start + i in spent:
            bits[i // 8] |= 1 << (7 - i % 8)
    return dict(start=start, max_bytes=max_bytes, count=count,
                remaining=NEXT_TID-start-count, hex=bits.hex())

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    cases = [page(start, cap) for start, cap in [
        (0, 1), (8, 7), (64, 8), (128, 8), (139, 8),
        (0, 32), (1, 1), (3, 8), (63, 8), (65, 8), (136, 8),
    ]]
    data = json.dumps(dict(next_tid=NEXT_TID, key_spends=KEY_SPENDS,
                           script_spends=SCRIPT_SPENDS, cases=cases), indent=2) + "\n"
    if args.check:
        if OUT.read_text() != data:
            raise SystemExit("Spentness page fixture differs")
    else:
        OUT.write_text(data)
    print(len(cases), "canonical bitmap page vectors", "checked" if args.check else "written")

if __name__ == "__main__":
    main()
