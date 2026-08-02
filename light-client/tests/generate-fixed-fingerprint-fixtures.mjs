/** Check confirmed-block wire fixtures against the independent semantic oracles.
 * Rust owns shared-v1 packed bytes; capnp-es owns synthetic client fixtures.
 * Check mode compares all public schema fields, not encoder allocation choices.
 * Run after building the client packages and regenerating semantic expectations.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const check = process.argv.includes('--check');
function output(path, value, readOnly = check) {
  const bytes = Buffer.from(value);
  if (readOnly) {
    if (!readFileSync(path).equals(bytes)) throw new Error(`Fixture differs: ${path}`);
  } else {
    writeFileSync(path, bytes);
  }
}
const scalarFields = [
  'height',
  'firstTid',
  'p2trOutputCount',
  'outputCount',
  'oneOutputTweaks',
  'twoOutputTweaks',
  'threeOutputTweaks',
  'spentTidCount',
];
const dataFields = [
  'blockHash',
  'previousBlockHash',
  'tweakOutputCounts',
  'tweaks',
  'tweakParity',
  'fullOutputKeys',
  'truncatedOutputHashes',
  'spentTids',
];
function wireFields(bytes) {
  const block = new Message(Uint8Array.from(bytes).buffer).getRoot(LightBlock);
  return Object.fromEntries([
    ...scalarFields.map((field) => [field, block[field]]),
    ...dataFields.map((field) => [field, Buffer.from(block[field].toUint8Array()).toString('hex')]),
  ]);
}
function outputBlock(path, bytes, readOnly = check) {
  if (!readOnly) {
    writeFileSync(path, bytes);
    return bytes;
  }
  const committed = readFileSync(path);
  // Includes malformed fixtures: compare raw schema fields before semantic decoding.
  assert.deepEqual(wireFields(committed), wireFields(bytes), `Fixture fields differ: ${path}`);
  return committed;
}
const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
const put = (b, field, bytes) => b[`_init${field}`](bytes.length).toUint8Array().set(bytes);
const makeFrame = (messages) => {
  const header = Buffer.alloc(8);
  header.write('BDSR');
  header.writeUInt32LE(messages.length, 4);
  const parts = [header];
  for (const m of messages) {
    const n = Buffer.alloc(4);
    n.writeUInt32LE(m.length);
    parts.push(n, m);
  }
  return Buffer.concat(parts);
};
function encode(block, allowInvalidLength = false) {
  const msg = new Message(),
    b = msg.initRoot(LightBlock);
  b.height = block.height;
  b.firstTid = block.first_tid;
  b.p2trOutputCount = block.p2tr_output_count;
  put(b, 'BlockHash', hex(block.block_hash).reverse());
  put(b, 'PreviousBlockHash', hex(block.previous_block_hash).reverse());
  const tweaks = block.tweaks,
    counts = new Map();
  let prior = 0,
    outputCount = 0;
  for (const tweak of tweaks) {
    const n = tweak.output_count;
    if (n < prior) throw Error('unsorted tweak directory');
    prior = n;
    counts.set(n, (counts.get(n) ?? 0) + 1);
    outputCount += n;
  }
  b.outputCount = outputCount;
  b.oneOutputTweaks = counts.get(1) ?? 0;
  b.twoOutputTweaks = counts.get(2) ?? 0;
  b.threeOutputTweaks = counts.get(3) ?? 0;
  const dir = [];
  for (const [count, number] of counts) {
    if (count < 4) continue;
    dir.push(count & 255, count >> 8, number & 255, number >> 8);
  }
  put(b, 'TweakOutputCounts', Uint8Array.from(dir));
  put(b, 'Tweaks', Uint8Array.from(tweaks.flatMap((t) => Array.from(hex(t.tweak).subarray(1)))));
  const parity = new Uint8Array(Math.ceil(tweaks.length / 8));
  for (let i = 0; i < tweaks.length; i++) if (tweaks[i].tweak.startsWith('03')) parity[i >> 3] |= 1 << (7 - (i & 7));
  put(b, 'TweakParity', parity);
  const full = hex(block.full_output_keys_hex ?? '');
  const fingerprints = full.length ? new Uint8Array() : hex(block.fingerprint_hex);
  if (full.length && full.length !== outputCount * 32) throw Error('incorrect full-key width');
  if (!allowInvalidLength && !full.length && fingerprints.length !== outputCount * 4)
    throw Error('incorrect 32-bit fingerprint length');
  put(b, 'FullOutputKeys', full);
  put(b, 'TruncatedOutputHashes', fingerprints);
  b.spentTidCount = block.spent_ids.length;
  put(b, 'SpentTids', hex(block.spent_hex));
  return Buffer.from(msg.toPackedArrayBuffer());
}
for (const family of ['shared-v1', 'pruning-safety']) {
  const base = join(root, 'tests', 'fixtures', family),
    oracle = JSON.parse(readFileSync(join(base, 'expectations.json'))),
    outputs = [];
  const readOnly = check || family === 'shared-v1';
  for (const c of oracle.cases) {
    const messages = [];
    for (const b of c.blocks) {
      const payload = encode(b),
        name = `${c.name}-${b.height}.capnp`;
      messages.push(outputBlock(join(base, name), payload, readOnly));
    }
    output(join(base, `${c.name}.range`), makeFrame(messages), readOnly);
    outputs.push(messages);
  }
  if (family === 'shared-v1') {
    output(join(base, 'empty.range'), makeFrame([]), readOnly);
  }
  if (family === 'pruning-safety') {
    for (const c of oracle.counterexamples) {
      const p = encode(c.block, c.decoder_rejects);
      c.packed_bytes = outputBlock(join(base, c.file), p).length;
    }
    oracle.measurements = oracle.cases.map((c, i) => {
      const ms = outputs[i];
      return {
        name: c.name,
        creation_bytes: ms[0].length,
        total_light_bytes: ms.reduce((a, b) => a + b.length, 0),
        range_bytes: makeFrame(ms).length,
      };
    });
    output(join(base, 'expectations.json'), JSON.stringify(oracle, null, 2) + '\n');
  }
  console.log(`${family}: ${oracle.cases.length} cases ${readOnly ? 'checked' : 'regenerated'}`);
}
// Standalone binary fixture used in decoder boundary checks.
const constant = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const basic = encode({
  height: 42,
  block_hash: Buffer.from(Array.from({ length: 32 }, (_, i) => i))
    .reverse()
    .toString('hex'),
  previous_block_hash: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 32))
    .reverse()
    .toString('hex'),
  first_tid: 100,
  p2tr_output_count: 7,
  tweaks: [
    { output_count: 1, tweak: `02${constant}` },
    { output_count: 1, tweak: `03${constant}` },
    { output_count: 2, tweak: `03${constant}` },
  ],
  fingerprint_hex: 'aac03020bcad1010eefe123410203040',
  spent_ids: [0, 99, 102],
  spent_hex: '9e35',
});
const basicPayload = outputBlock(join(root, 'tests/fixtures/light-block.capnp'), basic);
output(join(root, 'tests/fixtures/range.bin'), makeFrame([basicPayload]));
const widths = encode({
  height: 0xffffffff,
  block_hash: '00'.repeat(32),
  previous_block_hash: '00'.repeat(32),
  first_tid: 0x12345678,
  p2tr_output_count: 0xffff,
  tweaks: [],
  fingerprint_hex: '',
  spent_ids: [],
  spent_hex: '',
});
outputBlock(join(root, 'tests/fixtures/light-widths.capnp'), widths);
