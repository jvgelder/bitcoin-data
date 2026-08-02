/** Bitcoin consensus and serialization constants used when parsing full blocks. */

/** Serialized block header length. */
export const BLOCK_HEADER_BYTES = 80;
/** Maximum block weight (BIP141); also bounds the serialized block size. */
export const MAX_BLOCK_WEIGHT = 4_000_000;
/** 21 million BTC in satoshis. */
export const MAX_MONEY_SAT = 2_100_000_000_000_000n;

/**
 * Smallest serialized transaction without witness: version (4), input count (1),
 * one input with empty script (32 + 4 + 1 + 4), output count (1), one output with
 * empty script (8 + 1) and locktime (4).
 */
export const MIN_TRANSACTION_BYTES = 4 + 1 + (32 + 4 + 1 + 4) + 1 + (8 + 1) + 4;
/** Smallest block: header, one-byte transaction count and one transaction. */
export const MIN_BLOCK_BYTES = BLOCK_HEADER_BYTES + 1 + MIN_TRANSACTION_BYTES;

/** CompactSize prefixes: the next 2 or 4 bytes hold the value. */
export const COMPACT_SIZE_U16_MARKER = 0xfd;
export const COMPACT_SIZE_U32_MARKER = 0xfe;
export const COMPACT_SIZE_U16_BYTES = 1 + 2;
export const COMPACT_SIZE_U32_BYTES = 1 + 4;
export const MAX_U16 = 0xffff;

/** Coinbase inputs spend the null outpoint: all-zero txid and this index. */
export const COINBASE_PREVOUT_INDEX = 0xffff_ffff;
/** Consensus bounds on the coinbase scriptSig length. */
export const MIN_COINBASE_SCRIPT_BYTES = 2;
export const MAX_COINBASE_SCRIPT_BYTES = 100;

/** BIP141 witness commitment output: OP_RETURN, push 36, 0xaa21a9ed, 32-byte commitment. */
export const WITNESS_COMMITMENT_PREFIX = Uint8Array.of(0x6a, 0x24, 0xaa, 0x21, 0xa9, 0xed);
export const WITNESS_COMMITMENT_SCRIPT_BYTES = WITNESS_COMMITMENT_PREFIX.length + 32;
/** The coinbase witness holds exactly one item, the 32-byte reserved value. */
export const WITNESS_RESERVED_VALUE_BYTES = 32;

/** Hash and key sizes. */
export const HASH20_BYTES = 20;
export const HASH32_BYTES = 32;
export const COMPRESSED_PUBKEY_BYTES = 33;
export const X_ONLY_PUBKEY_BYTES = 32;

/** Script opcodes. */
export const OP_0 = 0x00;
export const OP_1 = 0x51;
export const OP_16 = 0x60;
export const OP_HASH160 = 0xa9;
export const OP_EQUAL = 0x87;
export const PUSH_20 = 0x14;
export const PUSH_32 = 0x20;

/** Witness program: version opcode (OP_0, OP_1..OP_16) plus one push of this many bytes. */
export const MIN_WITNESS_PROGRAM_BYTES = 2;
export const MAX_WITNESS_PROGRAM_BYTES = 40;
/** P2TR: OP_1 <32-byte x-only key>. */
export const P2TR_SCRIPT_BYTES = 2 + X_ONLY_PUBKEY_BYTES;
/** P2WSH: OP_0 <32-byte script hash>. */
export const P2WSH_SCRIPT_BYTES = 2 + HASH32_BYTES;
/** P2SH: OP_HASH160 <20-byte script hash> OP_EQUAL. */
export const P2SH_SCRIPT_BYTES = 2 + HASH20_BYTES + 1;
