@0xb17c0da7a4510001;

# Confirmed scan payload: no per-output canonical IDs or status columns.
struct LightBlock {
  height @0 :UInt32;
  blockHash @1 :Data;
  previousBlockHash @2 :Data;
  firstTid @3 :UInt32;
  outputCount @4 :UInt16;
  truncatedOutputHashes @5 :Data;
  spentTidCount @6 :UInt16;
  spentTids @7 :Data; # ascending Elias-delta key-path spends only; count above
  p2trOutputCount @8 :UInt16; # original ID span
  fullOutputKeys @9 :Data; # full_output_keys=true; mutually exclusive with fingerprints
  oneOutputTweaks @10 :UInt16;
  twoOutputTweaks @11 :UInt16;
  threeOutputTweaks @12 :UInt16;
  tweakOutputCounts @13 :Data; # sorted LE (UInt16 count >=4, UInt16 tweaks)
  tweaks @14 :Data; # concatenated 32-byte x coordinates, in group order
  tweakParity @15 :Data; # one MSB-first parity bit per tweak, across all groups
}

# Complete next-block template observation; amounts are advisory, not spendable.
struct MempoolLightBlock {
  tipHash @0 :Data;
  outputCount @1 :UInt16;
  truncatedOutputHashes @2 :Data;
  amounts @3 :Data; # parallel little-endian UInt64 satoshi amounts
  spentTidCount @4 :UInt16;
  spentTids @5 :Data;
  oneOutputTweaks @6 :UInt16;
  twoOutputTweaks @7 :UInt16;
  threeOutputTweaks @8 :UInt16;
  tweakOutputCounts @9 :Data;
  tweaks @10 :Data;
  tweakParity @11 :Data;
}
