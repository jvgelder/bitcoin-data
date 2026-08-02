# Implementing a Silent Payments light client

This protocol is designed to demonstrate that Silent Payments discovery can be simple, bandwidth-efficient and private with respect to the scan key, even in a browser. It is not a browser-specific protocol. Any wallet can implement the wire format or reuse the supplied libraries. The server serves the same public scan data to all wallets; the private scan key never has to leave the device.

## 1. Connect and establish a chain view

The HTTP interface is described in `server/openapi.json`. The exact binary schema is `server/schema/light.capnp`; `docs/PROTOCOL.md` describes framing and filtering, and `docs/PROTOCOL-REFERENCE.md` lists the source-derived fields and limits. OpenAPI describes the HTTP interface, not the inner Cap’n Proto encoding.

For example, with a locally running light server:

```sh
curl -fsS http://127.0.0.1:3000/manifest
curl -fsS http://127.0.0.1:3000/tip
curl -fsS -D headers.txt 'http://127.0.0.1:3000/blocks/light?start=850000' -o range.bin
```

Choose a start height within the archive and no later than its served tip (850000 is an example, not a universal birthday). The connected light server determines the target branch. Standard sync checks contiguous light-block hashes and parents and independently cross-checks genesis, archive origin, tip and saved cursor hashes. At each configurable interval of scanned blocks (100,000 by default), it randomly selects a block from the newly received portion of the page that crosses the interval and checks the independent provider's height/hash and raw 80-byte header. Verify the header hash, parent, compact target, network PoW limit and proof of work. For example, 215,000 scanned blocks at the default interval yield two periodic samples from the pages crossing those intervals, not a uniform sample of all historical blocks. The sample is discarded. No historical header gap is fetched in standard mode. A provider disagreement or unavailable sample produces a warning; if every responding provider returns a conflicting hash, the latest such warning is saved with the wallet and remains visible until a rescan or reset; invalid sampled header evidence is rejected, with fallback to other independent providers. Downloaded full blocks also undergo header proof-of-work checks.

Full header-chain verification is optional (off by default). In that mode the browser verifies every header's proof of work, contextual difficulty, timestamps, version and linkage from a selected trusted checkpoint and binds every light block to its header. At wallet setup choose the network default (mainnet Taproot activation, height 709,632; other networks genesis) or trusted Core retarget-boundary metadata. Archive origin and birthday must not predate that checkpoint in full mode. The header-only gap saves progress every 100 headers; later pages and restarts resume from bounded saved context. Enabling full mode on an already scanned wallet requires replay from the archive origin before restoring spendability. The built-in mainnet anchor metadata requires operator RPC provenance confirmation (see HEADER-VERIFICATION.md).

Independent Bitcoin providers are configured locally and their order is randomized for header batches and full-block retrieval. Never use the light server's origin for these requests. A provider height/hash disagreement is a warning, not a quorum requirement or a reason to switch to a different branch. Invalid header evidence cannot be used as proof. In full mode missing valid headers for the selected branch block verification; standard mode warns on unavailable samples. A tID is an indexer-assigned output identifier, not a Bitcoin consensus commitment. Do not mix tIDs from different networks, archive origins or branches.

## 2. Fetch and decode the light data

| Endpoint | Use |
| --- | --- |
| `/blocks/light?start=H` | Consecutive packed LightBlocks, in a BDSR envelope |
| `/blocks/H/light` | One packed LightBlock, without range framing |
| `/outputs/spentness?start=T` | Raw MSB-first advisory spentness bitmap in canonical tID order |
| `/blocks/spends?start=H` | Key-path spent tIDs, grouped by spending height |
| `/mempool/template` | Optional cached next-block scan snapshot (packed Cap’n Proto) |

A normal BDSR page starts with ASCII `BDSR`, a little-endian uint32 record count and then a little-endian uint32 length before each record. Decode each packed Cap’n Proto LightBlock with the public schema. Bound the total response size, frame lengths, unpacked sizes and work before allocating; reject truncation or trailing bytes.

A spentness page contains only raw bits. Its HTTP bit-count and bits-remaining headers control pagination; all pages must have the same served tip and exclusive tID boundary.

Read `x-bitcoindata-range-start`, `x-bitcoindata-range-end`, `x-bitcoindata-tip-height` and `x-bitcoindata-tip-hash`. The server chooses how many whole blocks fit. If `x-bitcoindata-next-start` is present, use it for the next request; otherwise the page must end at the advertised tip. Verify contiguous heights, block hashes at pinned boundaries, previous-hash linkage and tID anchors/counts. Full mode additionally verifies every header hash and parent. There is no `count`, `max_bytes` or client-selected snapshot parameter. On HTTP 409, discard inconsistent staged data and reconcile the chain; on HTTP 503, back off and retry.

Optional confirmed policy parameters:

- `full_output_keys=true`: return exact x-only keys instead of four-byte fingerprints. Default is false.
- `include_spent_ids=false`: omit the in-block key-path spend stream. Default is true. Retrieve spend history separately if needed for your accounting.
- `cutthrough_start=H`: permit whole spent-group omission at or above H. Omit when you need to retain spent key-path candidates for historical discovery. Individual script-path and qualifying reuse exclusions still apply independently; the light stream is not a complete transaction-history feed.

## 3. Match outputs locally

The wallet needs its BIP352 private scan key, public spend key, and the known BIP352 labels (including change label zero). The private spend key is not needed for discovery.

The indexer supplies a compressed scan point `T = input_hash * A` for each retained eligible transaction, where `A` is the sum of eligible input public keys and `input_hash` is defined by BIP352. The wire format groups points by retained output count. Reconstruct the point from its 32-byte x-coordinate and the corresponding MSB-first parity bit. The group directory determines the consecutive output slots belonging to each point. These slots are neither vouts nor tIDs.

For each point:

1. Calculate the compressed shared point `S = b_scan * T`, preserving parity.
2. Start the BIP352 counter at `k = 0`. Compute `t_k = tagged_hash("BIP0352/SharedSecret", compressed(S) || ser32_be(k))`.
3. Interpret `t_k` as a scalar. Reject zero or values greater than or equal to the secp256k1 order, rather than reducing modulo the order. For the base spend point and each known labeled spend point `B`, derive `P = B + t_k * G`. Reject infinity. Use `xonly(P)`, the 32-byte x-coordinate.
4. In fingerprint mode, calculate the four bytes below and test membership **only within this transaction's retained output group**. In full-key mode, compare x-only keys instead.
5. Keep all matches at that counter. If no candidate matches, stop this point's counter search. Otherwise continue with `k + 1`, bounded by the retained output count and BIP352's 2323-counter limit. Do not remove consumed fingerprint slots or skip a matching counter because it looks spent or too small; a collision or earlier counter can be required to discover a later output.

The confirmed fingerprint is:

```text
SHA256(SHA256(tag) || SHA256(tag) || block_hash_internal || xonly(P))[0:4]
tag = UTF8("bitcoindata/light-truncated-output-hash/v1")
```

`block_hash_internal` is the 32-byte internal-order hash in the binary LightBlock. Reverse a decoded display-order hash string before hashing. The tag is a fixed hash domain, not an API version. A fingerprint is only a 32-bit candidate filter: collisions are possible. Even an exact key in the light response is not proof of inclusion or value.

For example, if one group contains fingerprints for three outputs and your k=0 candidate matches, continue to k=1 even if the first candidate looks spent. If k=1 matches and k=2 does not, there are two candidate counters and one block download. Only the full-block checks can turn those candidates into payment observations. If k=0 does not match, advance to the next tweak.

See BIP352 at <https://bips.dev/352/> for label derivation and the complete cryptographic rules. The supplied scanner handles labels, point parity, counter continuity and bounded work; a wallet can reuse it instead of writing its own curve arithmetic.

## 4. Decide when to download a full block

| Situation | Action |
| --- | --- |
| No local candidate and no tracked spend signal | Skip the full block during ordinary sync and replay; advance contiguous light coverage. This is not a proof of absence. |
| One or more candidate matches in any group | Download the full block by its accepted hash once, even if several groups or counters match. |
| A known owned tID appears in a key-path spend stream | Download the spending block if needed to verify the actual input outpoint and update accounting. |
| Explicit independent receive audit | Download every selected block, including negative matches; this is diagnostic only. |

Do not treat global bitmap bits as definitive reasons to suppress a candidate download. They are advisory and can be used only with known canonical tIDs, never fingerprint positions. The reference scanner triggers a download for any matching candidate. An independent raw-block provider is preferable to the optional light-server proxy, because the latter can correlate your candidate downloads with your scan traffic. The proxy exposes `/block/{hash}/raw` only when enabled; it has no individual transaction endpoint.

## 5. Verify the block and recover real outputs

A candidate match is not wallet credit. For the full block:

1. Verify the raw block header hash and parent against the light block, decode nBits and verify PoW within the network limit. Verify transaction and witness commitments and the canonical P2TR output count.
2. Match exact native P2TR scripts (`0x51 0x20 || xonly(P)`) in actual transactions. Enforce transaction-local counter continuity starting at k=0, irrespective of vout ordering. A truncated false positive at k=0 must not unlock an unrelated exact k=1. The full transaction may have more P2TR outputs than its retained light group. Preserve distinct outpoints even when output keys repeat.
3. Derive and check exact scripts using the supplied scan point. Ordinary sync trusts that point; it does not fetch previous transactions or independently reconstruct BIP352 input derivation. An explicit receive audit can reconstruct points using txid-bound parent bytes without crediting wallet state.
4. Enumerate **every native P2TR output in block transaction/vout order**, including coinbase, ineligible and filtered outputs. If the zero-based P2TR ordinal is i, its canonical ID is `firstTid + i`. Verify the original count, ID overflow and continuity; do not use the light output index. Recover the real txid, vout, amount, script, label, spend derivation and creation block. Check same-block spends from actual inputs.

These checks establish exact script inclusion and value under the accepted block hash, not independent input-derived BIP352 ownership, full consensus validity or current unspentness. Keep candidates separate from verified observations and spendable funds. The browser wallet requires a verified creation body and contiguous light-block spend coverage through the selected tip, with matching spend signals resolved against exact input outpoints. The browser requires three confirmations for available funds; a receive with one or two confirmations remains pending, while a mined spend immediately makes the affected output unavailable. It trusts the correctness of scan points and completeness of the key-path spent-ID stream; missing spend records can overstate available balance. Negative light blocks do not require a body.

## 6. Track spend signals and reorgs

LightBlock `spentTidCount` is the number of sorted key-path spent IDs; `spentTids` carries the Elias-delta bitstream. Decode the first value as `tID + 1` (subtract one) and subsequent values as positive differences. Reject overflow, excess data, invalid padding and count mismatches. The separate `/blocks/spends` BDSR history contains, for each height, a 32-byte internal-order block hash followed by an empty stream or a little-endian uint32 count and the same bitstream. Script-path spend events are internal to the archive; the raw spentness bitmap includes both spend types.

Match spent IDs against locally known tIDs, not a list uploaded to the server. Register verified creations before processing spend signals in a page. An ID is a signal to check the actual spending transaction, not proof of a spend or a guarantee that an absent ID is unspent. Ordinary wallet sync and replay always request spent IDs. A complete stream is a trust assumption, not an independent proof of unspentness; script-path spends are not in the public stream. A pending transaction with no receive or tracked spend trigger may remain unresolved. Persist the accepted height/hash and tID anchor with the wallet state and ten prior accounting boundaries. In full mode also persist the rolling PoW context and at most ten raw headers. Discard processed light data and block bodies. On a reorg within this window, locate the common ancestor, reverse orphaned creations and spends using retained observations, restore exact-outpoint reservations and replay the replacement branch. Standard mode follows the selected server; full mode requires strictly more accumulated work for a different branch. A deeper reorg replays from the archive origin with a visible notice. A tID can be reassigned on a different branch.

### Download and retention summary

| Data | Source and lifetime |
| --- | --- |
| Manifest and tip | Light server, on connection/sync; current coordinates only |
| Raw Bitcoin headers | Standard: independent sample per configured interval (default 100,000), discarded; full mode: checkpoint context and every new height, retain at most ten raw headers (800 bytes before hex encoding) |
| Rolling checkpoint | Standard: height/hash at scan cursor only; full mode: additionally difficulty-period start time and nBits, last non-minimum nBits, median-time-past timestamps and cumulative work |
| Light block pages | Light server, every scanned height; discarded after processing |
| Full Bitcoin blocks | Independent provider by verified hash, only receive/spend matches or retained creation rechecks; discarded after verification |
| Previous transactions | Explicit diagnostic receive audits only; not ordinary sync |
| Wallet undo boundaries | Last ten prior accounting heads/tID anchors and cursor statistics; reverse wallet observations by creation and spend heights |
| Wallet ledger | Keys in separate encrypted vault; observations, derivations, history, reservations, labels and settings as required |
| Mempool template | Optional shared advisory snapshot; expired/replaced in memory |

Confirmation depth (three), rollback retention (ten), and sampled header interval are independent. Sampled PoW does not prove contextual difficulty or cumulative work. Header verification does not prove complete scan points or spent IDs, full transaction consensus or the globally greatest-work branch. Signet challenge authorization is not checked by headers alone. See [HEADER-VERIFICATION.md](HEADER-VERIFICATION.md), [WALLET-PERSISTENCE.md](WALLET-PERSISTENCE.md) and [REORG-REPLAY.md](REORG-REPLAY.md).

## 7. Optional unconfirmed discovery

`GET /mempool/template` has no depth parameter. It serves a complete shared packed Cap’n Proto `MempoolLightBlock`, refreshed every 30 seconds. The media type is `application/octet-stream`. The default maximum age is 90 seconds; use `X-Bitcoindata-Mempool-Age` and `X-Bitcoindata-Mempool-Max-Age` to reject stale data and expire observations. Match `tipHash` (internal byte order, as in LightBlock) against the locally verified and synchronized chain tip. Both freshness headers must be exposed by any cross-origin proxy.

The grouped counts, x-coordinate column and MSB-first tweak parity use the same encoding and order as confirmed LightBlock. The parallel `truncatedOutputHashes` column contains 16 bytes per output; `amounts` contains one little-endian uint64 satoshi amount per output. `outputCount` is the number of rows across both columns. `spentTidCount` and `spentTids` use the same sorted Elias-delta encoding as LightBlock. Reject inconsistent counts, invalid points, malformed streams, excess column bytes and amounts outside Bitcoin’s money range. A snapshot is limited to 20,000 output rows and 50,000 spent IDs; oversized snapshots are not partially served.

For each tweak derive candidate BIP352 output keys locally, including configured labels, and compare the following fingerprint against the corresponding group:

```text
SHA256(SHA256(tag) || SHA256(tag) || compressed_tweak || xonly(P))[0:16]
tag = UTF8("bitcoindata/mempool-output/v1")
```

The matching row supplies an advisory satoshi amount. Use the same counter-continuity rules as confirmed scanning. No transaction ID, witness ID or output index is transmitted. A match is not independently verified, and the template alone cannot identify a transaction to fetch. Show possible incoming amounts separately, never in the confirmed or spendable balance. Replace the previous remote observation on successful refresh; expire it on age or chain-tip change. Absence is not evidence of eviction, replacement or conflict. Keep locally signed outgoing transactions and exact input reservations independently. Pending spent IDs are advisory and do not change confirmed accounting. Verify actual outputs and assign canonical tIDs only from confirmed blocks.

## 8. Reuse the implementation

The repository provides these local workspace packages:

- `@bitcoindata/common`: shared generic utilities and Bitcoin identity types.
- `bitcoin-headers`: independent header verification and cumulative chainwork.
- `sp-light-client-core`: transport-independent cryptography, scanning, recovery and Bitcoin block evidence verification.
- `sp-light-client`: HTTP client and codecs for the public binary/JSON formats; no wallet state required.
- `@silent-payments/wallet`: reusable wallet accounting and spending logic.

For example, given an independently verified header chain and block provider implementing the documented `BlockSource` interface:

```ts
import { LightBlockClient, scanBlock } from 'sp-light-client/client';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';

const source = new LightBlockClient(lightUrl, { fetch: transport });
const scanner = await ReceiveScanner.create({ privateScanKey, spendPublicKey }, CLIENT_SCAN_POLICY, labels, signal);
const result = await scanBlock({
  lightSource: source,
  blockSource,
  chain,
  scanner,
  height,
  signal,
});
```

Here the caller supplies the keys, BIP352 label indices, bounded fetch transport, chain, provider, height and cancellation signal. `scanBlock` fetches and verifies candidate observations; the caller owns pagination, persistent accounting, reorgs and spendability. For transport-independent integrations use `ReceiveScanner.probe` and `scanVerifiedReceiveBlock`. See the package READMEs and examples under `light-client/packages/` and `light-client/examples/`.

## Privacy and trust boundary

The scan key and payment matching stay local, unlike remote-scanning designs that require the scan key. That does not guarantee anonymity. A provider can observe IP addresses, requested heights, timing and full-block or transaction retrieval. Independent providers and privacy-aware transport help reduce direct correlation but cannot eliminate it. Ordinary sync does not request input ancestry, reducing that disclosure. Explicit audits may still request previous transactions. The light server can omit or forge scan points or omit spends; local verification of matches cannot prove completeness or independently establish the input-derived scan point. Chain selection relies on the independent provider, not local accumulated-work verification. The browser demonstration is not a substitute for a full Bitcoin node. No measured bandwidth, synchronization time or hardware-performance guarantee is implied by these instructions.
