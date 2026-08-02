/** PSBT field types and protocol constants (BIP-174, BIP-370, BIP-371, BIP-375, BIP-376). */

// Global map.
export const PSBT_GLOBAL_UNSIGNED_TX = 0x00;
export const PSBT_GLOBAL_TX_VERSION = 0x02;
export const PSBT_GLOBAL_FALLBACK_LOCKTIME = 0x03;
export const PSBT_GLOBAL_INPUT_COUNT = 0x04;
export const PSBT_GLOBAL_OUTPUT_COUNT = 0x05;
export const PSBT_GLOBAL_TX_MODIFIABLE = 0x06;
export const PSBT_GLOBAL_SP_ECDH_SHARE = 0x07;
export const PSBT_GLOBAL_SP_DLEQ = 0x08;
export const PSBT_GLOBAL_VERSION = 0xfb;

// Input maps.
export const PSBT_IN_NON_WITNESS_UTXO = 0x00;
export const PSBT_IN_WITNESS_UTXO = 0x01;
export const PSBT_IN_PARTIAL_SIG = 0x02;
export const PSBT_IN_SIGHASH_TYPE = 0x03;
export const PSBT_IN_REDEEM_SCRIPT = 0x04;
export const PSBT_IN_WITNESS_SCRIPT = 0x05;
export const PSBT_IN_BIP32_DERIVATION = 0x06;
export const PSBT_IN_FINAL_SCRIPTSIG = 0x07;
export const PSBT_IN_FINAL_SCRIPTWITNESS = 0x08;
export const PSBT_IN_PREVIOUS_TXID = 0x0e;
export const PSBT_IN_OUTPUT_INDEX = 0x0f;
export const PSBT_IN_SEQUENCE = 0x10;
export const PSBT_IN_REQUIRED_TIME_LOCKTIME = 0x11;
export const PSBT_IN_REQUIRED_HEIGHT_LOCKTIME = 0x12;
export const PSBT_IN_TAP_KEY_SIG = 0x13;
export const PSBT_IN_TAP_SCRIPT_SIG = 0x14;
export const PSBT_IN_TAP_INTERNAL_KEY = 0x17;
export const PSBT_IN_SP_ECDH_SHARE = 0x1d;
export const PSBT_IN_SP_DLEQ = 0x1e;
export const PSBT_IN_SP_SPEND_BIP32_DERIVATION = 0x1f;
export const PSBT_IN_SP_TWEAK = 0x20;

// Output maps.
export const PSBT_OUT_AMOUNT = 0x03;
export const PSBT_OUT_SCRIPT = 0x04;
export const PSBT_OUT_SP_V0_INFO = 0x09;
export const PSBT_OUT_SP_V0_LABEL = 0x0a;

/** PSBT_GLOBAL_TX_MODIFIABLE flag bits (BIP-370). */
export const TX_MODIFIABLE_INPUTS = 1 << 0;
export const TX_MODIFIABLE_OUTPUTS = 1 << 1;
export const TX_MODIFIABLE_HAS_SIGHASH_SINGLE = 1 << 2;

/** Sighash types. A 64-byte Schnorr signature implies SIGHASH_DEFAULT. */
export const SIGHASH_DEFAULT = 0x00;
export const SIGHASH_ALL = 0x01;
export const SIGHASH_NONE = 0x02;
export const SIGHASH_SINGLE = 0x03;
export const SIGHASH_ANYONECANPAY = 0x80;
export const SCHNORR_SIGNATURE_BYTES = 64;

/** nLockTime values at or above this are timestamps, below it block heights. */
export const LOCKTIME_THRESHOLD = 500_000_000;

/** Fixed-width field values. Script and key sizes are in encoding/bitcoin.ts. */
export const U32_BYTES = 4;
export const I64_BYTES = 8;
