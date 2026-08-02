import { tweakOutputCount } from 'sp-light-client-core/encoding';
import type { DecodedLightBlock } from 'sp-light-client-core/types';

export interface BlockSummary {
  height: number;
  blockHash: string;
  previousBlockHash: string;
  firstTid: number;
  outputCount: number;
  tweakCount: number;
  truncatedHashBytes: number;
  spentCount: number;
  spentIdBytes: number;
}

export interface ContinuityResult {
  ok: true;
}

export function summarizeBlock(block: DecodedLightBlock): BlockSummary {
  return {
    height: block.height,
    blockHash: block.block_hash,
    previousBlockHash: block.previous_block_hash,
    firstTid: block.first_tid,
    outputCount: tweakOutputCount(block.tweaks),
    tweakCount: block.tweaks.outputCounts.length,
    truncatedHashBytes: block.truncated_output_hash_bytes,
    spentCount: block.spent_count,
    spentIdBytes: block.spent_id_bytes,
  };
}

export function assertRangeContinuity(
  blocks: DecodedLightBlock[],
  expectedStart: number,
  previousLocalHash?: string,
): ContinuityResult {
  if (blocks.length === 0) {
    throw new Error('range response contained no blocks');
  }

  if (blocks[0].height !== expectedStart) {
    throw new Error(`range starts at ${blocks[0].height}, expected ${expectedStart}`);
  }

  if (previousLocalHash && blocks[0].previous_block_hash !== previousLocalHash) {
    throw new Error(
      `chain continuity failed at ${blocks[0].height}: previous hash ${shortHash(blocks[0].previous_block_hash)} does not match local ${shortHash(previousLocalHash)}`,
    );
  }

  for (let i = 1; i < blocks.length; i += 1) {
    const prev = blocks[i - 1];
    const current = blocks[i];
    if (current.height !== prev.height + 1) {
      throw new Error(`height gap between ${prev.height} and ${current.height}`);
    }
    if (current.previous_block_hash !== prev.block_hash) {
      throw new Error(
        `chain continuity failed between ${prev.height} and ${current.height}: ${shortHash(current.previous_block_hash)} != ${shortHash(prev.block_hash)}`,
      );
    }
  }

  return { ok: true };
}

function shortHash(hash: string): string {
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}
