import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Point } from 'sp-light-client-core/crypto';
import { bytesToHex } from '@bitcoindata/common';
import {
  applyRecoveryBlock,
  finishRecovery,
  hasOutputFingerprint,
  recoverMatches,
  startRecovery,
  verifyFullBlock,
  verifySpend,
} from 'sp-light-client-core/scanning';
import {
  coinbase,
  lightFor,
  makeBlock,
  packFingerprints,
  payment,
  scriptA,
  scriptB,
  spend,
  witnessBlock,
} from '../support/block';

describe('recovery commitments and collisions', () => {
  it('matches the server hash domain and byte order against an independent Python vector', () => {
    const vector = JSON.parse(
      readFileSync(new URL('../../../../../tests/fixtures/recovery-fingerprint.json', import.meta.url), 'utf8'),
    );
    const light = lightFor(makeBlock([coinbase()]));
    light.block_hash = vector.block_hash;
    light.truncated_output_hashes = packFingerprints([BigInt(vector.fingerprint)], vector.width);
    expect(hasOutputFingerprint(light, vector.script_pubkey)).toBe(true);
    light.block_hash = '00'.repeat(32);
    expect(hasOutputFingerprint(light, vector.script_pubkey)).toBe(false);
  });
  it('treats a 32-bit fingerprint-only hit as a download trigger, not ownership', () => {
    const block = makeBlock([coinbase(), payment()]);
    const candidate = `5120${bytesToHex(Point.BASE.multiply(4n).toBytes(true).subarray(1))}`;
    const light = lightFor(block, 42, 500, [candidate]);
    expect(hasOutputFingerprint(light, candidate)).toBe(true);
    // The server's advertised fingerprint alone cannot establish ownership.
    expect(recoverMatches(light, verifyFullBlock(light, block.toBuffer()), [candidate])).toEqual([]);
  });
  it('counts all P2TR outputs and preserves duplicate exact keys as distinct outpoints', () => {
    const tx = payment();
    const block = makeBlock([coinbase(), tx]);
    const outputs = recoverMatches(lightFor(block), verifyFullBlock(lightFor(block), block.toBuffer()), [
      scriptA,
      scriptA,
    ]);
    expect(outputs.map((output) => [output.tid, output.vout, output.valueSat])).toEqual([
      [501, 0, 1000],
      [502, 2, 2000],
    ]);
    expect(outputs.every((output) => output.txid === tx.getId())).toBe(true);
    expect(outputs.map((output) => output.coinbase)).toEqual([false, false]);
  });
  it('rejects a changed header, body, previous hash, P2TR count and trailing bytes', () => {
    const block = makeBlock([coinbase(), payment()]);
    const light = lightFor(block);
    expect(verifyFullBlock(light, block.toBuffer()).block.getId()).toBe(light.block_hash);
    const header = block.toBuffer();
    header[76] ^= 1;
    expect(() => verifyFullBlock(light, header)).toThrow('hash mismatch');
    const tampered = makeBlock([coinbase(), payment()]);
    tampered.transactions![1].outs[0].value += 1n;
    expect(() => verifyFullBlock(light, tampered.toBuffer())).toThrow('commitment');
    expect(() => verifyFullBlock({ ...light, previous_block_hash: '11'.repeat(32) }, block.toBuffer())).toThrow(
      'previous hash',
    );
    expect(() => verifyFullBlock({ ...light, p2tr_output_count: 5 }, block.toBuffer())).toThrow('P2TR count');
    expect(() => verifyFullBlock(light, new Uint8Array([...block.toBuffer(), 0]))).toThrow('trailing');
  });
  it('checks witness commitments and rejects stripped or altered witness bodies', () => {
    const block = witnessBlock();
    const light = lightFor(block);
    expect(() => verifyFullBlock(light, block.toBuffer())).not.toThrow();
    block.transactions![1].ins[0].witness[0][0] ^= 1;
    expect(() => verifyFullBlock(light, block.toBuffer())).toThrow('commitment');
    for (const tx of block.transactions!) for (const input of tx.ins) input.witness = [];
    expect(() => verifyFullBlock(light, block.toBuffer())).toThrow('witness reserved');
  });
  it('rejects duplicate transactions even if the Merkle root matches', () => {
    const tx = payment();
    const block = makeBlock([coinbase(), tx, tx]);
    expect(() => verifyFullBlock(lightFor(block), block.toBuffer())).toThrow('duplicate');
  });
  it('confirms a spend only for the exact recovered outpoint', () => {
    const parent = payment();
    const creation = makeBlock([coinbase(), parent]);
    const output = recoverMatches(lightFor(creation), verifyFullBlock(lightFor(creation), creation.toBuffer()), [
      scriptA,
    ])[0];
    const child = spend(parent);
    const next = makeBlock([coinbase(43), child], creation.getId(), 2);
    const nextLight = lightFor(next, 43, 504, [], [501]);
    expect(verifySpend(nextLight, next.toBuffer(), output)).toBe(child.getId());
    expect(() => verifySpend(nextLight, next.toBuffer(), { ...output, vout: 2 })).toThrow('does not spend');
  });
});

describe('fixed snapshot spentness replay', () => {
  it('applies same-block creations before spends and keeps unspent duplicates separate', () => {
    const parent = payment();
    const child = spend(parent);
    const block = makeBlock([coinbase(), parent, child]);
    const light = lightFor(block, 42, 500, [scriptA], [501]);
    const session = applyRecoveryBlock(startRecovery(42, { height: 42, block_hash: block.getId() }), light, {
      verifiedBlock: verifyFullBlock(light, block.toBuffer()),
      candidateScripts: [scriptA],
    });
    const outputs = finishRecovery(session);
    expect(outputs.map((output) => [output.tid, output.spentness])).toEqual([
      [501, 'confirmed-spent'],
      [502, 'confirmed-unspent'],
    ]);
    expect(outputs[0].spendingTxid).toBe(child.getId());
  });
  it('replays later spent signals without calling them independently confirmed', () => {
    const parent = payment();
    const first = makeBlock([coinbase(), parent]);
    const second = makeBlock([coinbase(43), spend(parent)], first.getId(), 2);
    let session = startRecovery(42, { height: 43, block_hash: second.getId() });
    session = applyRecoveryBlock(session, lightFor(first), {
      verifiedBlock: verifyFullBlock(lightFor(first), first.toBuffer()),
      candidateScripts: [scriptA],
    });
    session = applyRecoveryBlock(session, lightFor(second, 43, 504, [], [501]));
    expect(finishRecovery(session).map((output) => output.spentness)).toEqual(['spend-signal', 'confirmed-unspent']);
  });
  it('detects omitted script-path/key-path spends from full blocks', () => {
    const parent = payment();
    const first = makeBlock([coinbase(), parent]);
    const second = makeBlock([coinbase(43), spend(parent)], first.getId(), 2);
    let session = startRecovery(42, { height: 43, block_hash: second.getId() });
    session = applyRecoveryBlock(session, lightFor(first), {
      verifiedBlock: verifyFullBlock(lightFor(first), first.toBuffer()),
      candidateScripts: [scriptA],
    });
    session = applyRecoveryBlock(session, lightFor(second, 43, 504, [], []), {
      verifiedBlock: verifyFullBlock(lightFor(second, 43, 504, [], []), second.toBuffer()),
    });
    expect(finishRecovery(session).map((output) => output.spentness)).toEqual(['confirmed-spent', 'confirmed-unspent']);
  });
  it('advances unspentness across a contiguous light-only block', () => {
    const first = makeBlock([coinbase(), payment()]);
    const second = makeBlock([coinbase(43)], first.getId(), 2);
    const third = makeBlock([coinbase(44)], second.getId(), 3);
    let session = startRecovery(42, { height: 44, block_hash: third.getId() });
    session = applyRecoveryBlock(session, lightFor(first), {
      verifiedBlock: verifyFullBlock(lightFor(first), first.toBuffer()),
      candidateScripts: [scriptA],
    });
    session = applyRecoveryBlock(session, lightFor(second, 43, 504, []));
    session = applyRecoveryBlock(session, lightFor(third, 44, 505, []), {
      verifiedBlock: verifyFullBlock(lightFor(third, 44, 505, []), third.toBuffer()),
    });
    expect(finishRecovery(session).every((output) => output.spentness === 'confirmed-unspent')).toBe(true);
  });
  it('rejects early completion, stale snapshot hashes, height gaps and anchor mismatches', () => {
    const first = makeBlock([coinbase(), payment()]);
    const second = makeBlock([coinbase(43)], first.getId(), 2);
    const session = applyRecoveryBlock(startRecovery(42, { height: 43, block_hash: second.getId() }), lightFor(first));
    expect(() => finishRecovery(session)).toThrow('snapshot');
    expect(() => applyRecoveryBlock(session, lightFor(second, 44, 504, []))).toThrow('height mismatch');
    expect(() => applyRecoveryBlock(session, lightFor(second, 43, 505, []))).toThrow('continuity');
    expect(() =>
      applyRecoveryBlock({ ...session, snapshotTipHash: '00'.repeat(32) }, lightFor(second, 43, 504, [])),
    ).toThrow('snapshot hash');
  });
  it('stops if a light spent signal conflicts with the exact full-block inputs', () => {
    const first = makeBlock([coinbase(), payment()]);
    const second = makeBlock([coinbase(43)], first.getId(), 2);
    const session = applyRecoveryBlock(startRecovery(42, { height: 43, block_hash: second.getId() }), lightFor(first), {
      verifiedBlock: verifyFullBlock(lightFor(first), first.toBuffer()),
      candidateScripts: [scriptA],
    });
    expect(() =>
      applyRecoveryBlock(session, lightFor(second, 43, 504, [], [501]), {
        verifiedBlock: verifyFullBlock(lightFor(second, 43, 504, [], [501]), second.toBuffer()),
      }),
    ).toThrow('disagrees');
  });
  it('requires creation proof before adding candidates and rejects late insertion', () => {
    const first = makeBlock([coinbase(), payment()]);
    const light = lightFor(first);
    const initial = startRecovery(42, { height: 42, block_hash: first.getId() });
    expect(() => applyRecoveryBlock(initial, light, { candidateScripts: [scriptB] })).toThrow('full block required');
    const advanced = applyRecoveryBlock(initial, light);
    expect(() =>
      applyRecoveryBlock(advanced, light, {
        verifiedBlock: verifyFullBlock(light, first.toBuffer()),
        candidateScripts: [scriptA],
      }),
    ).toThrow('height mismatch');
  });
});
