"""Independent hashlib fixture for the internal compact outpoint index."""
from pathlib import Path
import argparse
import hashlib
import json
salt = bytes(range(32))
txid = bytes(reversed(range(32)))
vout = 0x01020304
tag = hashlib.sha256(b"bitcoindata/outpoint-index-key/v1").digest()
digest = hashlib.sha256(tag + tag + salt + txid + vout.to_bytes(4, "big")).digest()
fixture = {"format": "salted-sha256-128-v1", "salt": salt.hex(), "txid_internal_bytes": txid.hex(), "vout": vout, "key_hex": digest[:16].hex()}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
path = Path(__file__).parent / "fixtures/outpoint-index-v1.json"
expected = json.dumps(fixture, indent=2) + "\n"
if args.check:
    if path.read_text() != expected:
        raise SystemExit("Outpoint fixture differs")
    print("Independent outpoint fixture checked")
else:
    path.write_text(expected)
