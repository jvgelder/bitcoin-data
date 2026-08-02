import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { decodeBudgetedMessages, validatePackedMessage, parseBinaryRangeFrame } from 'sp-light-client/codec';
import { LIGHT_BLOCK_BYTES } from 'sp-light-client/resources';

const fixture = new Uint8Array(
  readFileSync(new URL('../../../../../tests/fixtures/light-block.capnp', import.meta.url)),
);

function zeroPacked(expanded: number): Uint8Array {
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(4, (expanded - 8) / 8, true);
  let tag = 0;
  const payload: number[] = [];
  for (let i = 0; i < 8; i++)
    if (header[i]) {
      tag |= 1 << i;
      payload.push(header[i]);
    }
  const packed = [tag, ...payload];
  let words = (expanded - 8) / 8;
  while (words) {
    const run = Math.min(words, 256);
    packed.push(0, run - 1);
    words -= run;
  }
  return new Uint8Array(packed);
}

describe('decoder aggregate budgets', () => {
  it('bounds aggregate expansion before decoding any roots', async () => {
    const packed = zeroPacked(16 * 1024 * 1024);
    expect(validatePackedMessage(packed)).toBe(16 * 1024 * 1024);
    await expect(decodeBudgetedMessages(Array(5).fill(packed))).rejects.toThrow('range expansion');
  });
  it('accepts a byte-bounded page above the former decoded item cap', async () => {
    const msg = new Message();
    const root = msg.initRoot(LightBlock);
    root._initBlockHash(32);
    root._initPreviousBlockHash(32);
    root.firstTid = 0;
    root.p2trOutputCount = 65535;
    root.spentTidCount = 65535;
    const spent = root._initSpentTids(8192).toUint8Array();
    spent.fill(255);
    spent[8191] = 254;
    const bytes = new Uint8Array(msg.toPackedArrayBuffer());
    const blocks = await decodeBudgetedMessages(Array(4).fill(bytes));
    expect(blocks.reduce((sum, block) => sum + block.spent_count, 0)).toBe(262140);
    expect(blocks.every((block) => block.spent_ids.length === 8192)).toBe(true);
    expect(blocks.every((block) => block.tweaks.outputCounts instanceof Uint16Array)).toBe(true);
  });
  it('rejects oversized frame messages without copying them', () => {
    const bytes = new Uint8Array(12);
    bytes.set([66, 68, 83, 82, 1]);
    new DataView(bytes.buffer).setUint32(8, LIGHT_BLOCK_BYTES + 1, true);
    expect(() => parseBinaryRangeFrame(bytes)).toThrow('message byte limit');
  });
  it('supports cancellation between bounded decode units', async () => {
    const controller = new AbortController();
    const promise = decodeBudgetedMessages([fixture, fixture], controller.signal);
    controller.abort(new Error('stop'));
    await expect(promise).rejects.toThrow('stop');
  });
});
