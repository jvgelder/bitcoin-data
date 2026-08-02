@0x8102e8fb2ff651b0;

# Immutable stored block; spend streams describe outputs spent in this block.
struct StoredLightBlock @0xb183756d64cd91a6 {
  height @0 :UInt32;
  blockHash @1 :Data;
  previousBlockHash @2 :Data;
  firstTid @3 :UInt32;
  tweakOutputCounts @4 :Data; # exceptional groups only: LE (count >=4, tweaks)
  tweaks @5 :Data; # 33-byte compressed points
  truncatedOutputHashes @6 :Data; # 4-byte wire fingerprints per output, in grouped order
  spentTids @7 :Data; # Count-prefixed Elias-delta key-path spends.
  p2trOutputCount @8 :UInt32;
  fullOutputKeys @9 :Data; # 32-byte x-only keys per output
  outputOffsets @10 :Data; # LE UInt16 (tID-firstTid), parallel to output keys
  oneOutputTweaks @11 :UInt16;
  twoOutputTweaks @12 :UInt16;
  threeOutputTweaks @13 :UInt16;
  scriptSpentTids @14 :Data; # Count-prefixed Elias-delta script-path spends.
}

