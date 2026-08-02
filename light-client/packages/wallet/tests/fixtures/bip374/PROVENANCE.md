# BIP374 vectors

Source: https://github.com/bitcoin/bips/tree/fc874dd5d34239e070c0fdb8c4ed6a1dd2a94147/bip-0374

Original CSV files retained byte-for-byte; vectors.json is their csv.DictReader
conversion. Tests select the standard secp256k1 generator used by BIP375:
6 generation and 12 verification cases. The 5 custom-generator cases in each
file are outside this API and are explicitly excluded, not claimed as passing.

BIP374 authors: Andrew Toth, Ruben Somsen, Sebastian Falbesoner.
License: BSD-2-Clause, as declared in bip-0374.mediawiki. See LICENSE.

SHA256:
- test_vectors_generate_proof.csv: `d5c23db2eca645f63502de45802bd9b5630ff2213bd9c5874dc23df5c275ce35`
- test_vectors_verify_proof.csv: `e3b10044308a4fe4947abc1cb0e49e02910c97a489a88f4b2dfdacd6f1a9a508`
