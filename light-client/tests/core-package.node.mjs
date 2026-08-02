import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseBinaryRangeFrame, decodeLightBlock } from 'sp-light-client/codec';

const root = process.argv[2] ? new URL('file://' + process.argv[2]) : new URL('../../tests/fixtures/', import.meta.url);
const bytes = new Uint8Array(readFileSync(new URL(root + 'range.bin', import.meta.url)));
const { messages } = parseBinaryRangeFrame(bytes);
assert.ok(messages.length > 0);
assert.equal(decodeLightBlock(messages[0]).height, 42);
console.log('Packed ESM consumer: public codec exports load and decode a fixture.');
