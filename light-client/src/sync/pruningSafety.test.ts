import { verifiedScanFetcher, verifiedBlockFetcher } from '../../packages/sp-light-client-core/tests/support/block';
import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { blockSpentTids, tweakEntries } from 'sp-light-client-core/encoding';
import { Block } from 'bitcoinjs-lib';
import { bytesToHex } from '@bitcoindata/common';
import { pendingSyncProfile } from './pendingWallet';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { decodeFingerprints } from 'sp-light-client-core/fingerprints';
import { decodeLightBlock } from 'sp-light-client/codec';
import { parseBinaryRangeFrame } from 'sp-light-client/codec';
import { importWalletKeyMaterial } from '../wallet/keys/walletKeys';
import { initialLightClientState } from '../wallet/lightClientState';
import { setNetwork, setTip } from './syncState';
import { setWalletKey } from '../wallet/walletIdentityState';
import { ReceiveScanner, scanReceiveBlock } from 'sp-light-client-core/scanning';
import { prepareWalletPage } from './walletPage';
interface InputBlock {
  height: number;
  raw_hex: string;
  block_hash: string;
}
interface Output {
  tid: number;
  vout: number;
  k: number;
  label: number | null;
  value_sat: number;
  spent_height: number | null;
}
interface Scenario {
  name: string;
  blocks: InputBlock[];
  expected_outputs: Output[];
  expected_balance_sat: number;
  expected_spent_tid: number;
}
interface Inputs {
  wallet: { private_scan_key: string; private_spend_key: string };
  collision: { width: number; k: number };
  scenarios: Scenario[];
}
interface Case {
  name: string;
  scenario: string;
  full_output_keys: boolean;
  reuse: boolean;
  cut: boolean;
  blocks: {
    height: number;
    fingerprint_hex: string;
    tweaks: { output_count: number; tweak: string }[];
    spent_ids: number[];
  }[];
}
interface Oracle {
  cases: Case[];
  counterexamples: { name: string; file: string; decoder_rejects: boolean }[];
}
const base = new URL('../../../tests/fixtures/pruning-safety/', import.meta.url);
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, base)));
const input: Inputs = JSON.parse(readFileSync(new URL('inputs.json', base), 'utf8'));
const oracle: Oracle = JSON.parse(readFileSync(new URL('expectations.json', base), 'utf8'));
const wallet = importWalletKeyMaterial({
  privateScanKey: input.wallet.private_scan_key,
  privateSpendKey: input.wallet.private_spend_key,
});
const scanner = () => new ReceiveScanner(wallet, CLIENT_SCAN_POLICY, [3]);
const raw = (block: InputBlock) => new Uint8Array(Buffer.from(block.raw_hex, 'hex'));
describe('task 41 production wire -> receive recovery -> wallet accounting', () => {
  for (const test of oracle.cases)
    it(test.name, async () => {
      const scenario = input.scenarios.find((s) => s.name === test.scenario)!;
      const frame = parseBinaryRangeFrame(read(`${test.name}.range`));
      const blocks = frame.messages.map((bytes) => decodeLightBlock(bytes));
      expect(blocks).toHaveLength(scenario.blocks.length);
      expect(Array.from(tweakEntries(blocks[0].tweaks))).toEqual(test.blocks[0].tweaks);
      expect(blocks[0].tweaks.outputCounts[0]).toBe(3);
      expect(blocks[0].truncated_output_hashes).toEqual(
        new Uint8Array(Buffer.from(test.full_output_keys ? '' : test.blocks[0].fingerprint_hex, 'hex')),
      );
      expect(Array.from(blockSpentTids(blocks.at(-1)!))).toEqual([scenario.expected_spent_tid]);
      const fetch = vi.fn(async () => raw(scenario.blocks[0]));
      const scan = await scanReceiveBlock(blocks[0], scanner(), verifiedScanFetcher(blocks[0], fetch));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(
        scan.outputs.map((o) => [o.tid, o.vout, o.silentPayment.k, o.silentPayment.label ?? null, o.valueSat]),
      ).toEqual(scenario.expected_outputs.map((o) => [o.tid, o.vout, o.k, o.label, o.value_sat]));
      // Collision at k=3 is a download hint only, never another owned output.
      if (test.scenario === 'later-spend' && !test.full_output_keys) {
        // The 32-bit fingerprint eliminates this older narrow-width collision fixture.
        expect((await scanner().probe(blocks[0])).groups[0].candidates.some((c) => c.k === input.collision.k)).toBe(
          false,
        );
        expect(scan.outputs.some((o) => o.silentPayment.k === input.collision.k)).toBe(false);
      }
      if (test.scenario === 'owned-collision' && !test.full_output_keys) {
        const hashes = decodeFingerprints(blocks[0].truncated_output_hashes, 32, 3);
        expect(hashes[1]).not.toBe(hashes[2]); // The former narrow-width collision disappears with 32-bit fingerprints.
        expect(scan.outputs.map((o) => o.silentPayment.k)).toEqual([2, 0, 1]);
      }
      let state = setWalletKey(setNetwork(initialLightClientState, 'regtest'), wallet);
      state = setTip(state, { height: scenario.blocks.at(-1)!.height, block_hash: scenario.blocks.at(-1)!.block_hash });
      const fetchPage = vi.fn(async (light: { height: number }) =>
        raw(scenario.blocks.find((b) => b.height === light.height)!),
      );
      const next = await prepareWalletPage(
        state,
        blocks,
        scanner(),
        verifiedBlockFetcher(fetchPage),
        new AbortController().signal,
      );
      expect(fetchPage).toHaveBeenCalledTimes(blocks.length);
      expect(next.wallet.balanceSat).toBe(scenario.expected_balance_sat);
      expect(next.spendableUtxos.map((o) => [o.tid, o.vout, o.valueSat, o.labelId])).toEqual([
        [scenario.expected_outputs[0].tid, 0, 700, 1],
        [scenario.expected_outputs[2].tid, 3, 1200, 4],
      ]);
      expect(next.walletOutputs.find((o) => o.uid === scenario.expected_spent_tid)?.status).toBe('confirmed-spent');
      expect(next.walletOutputs).toHaveLength(3);
      expect(state.walletOutputs).toEqual([]); // Page preparation does not mutate input state.
    });
});
describe('removing genuine k links gives incomplete recovery', () => {
  for (const test of oracle.counterexamples)
    it(test.name, async () => {
      if (test.decoder_rejects) {
        expect(() => decodeLightBlock(read(test.file))).toThrow(/fingerprint|length|coverage|representation/i);
        return;
      }
      const light = decodeLightBlock(read(test.file));
      expect(light.tweaks.outputCounts[0]).toBe(3);
      const result = await scanReceiveBlock(
        light,
        scanner(),
        verifiedScanFetcher(light, async () => raw(input.scenarios[0].blocks[0])),
      );
      // Removing a real payment can hide later k values; earlier exact matches remain valid.
      const expected = test.name === 'drop-vout-prefix' ? [0, 1] : test.name === 'drop-vout-suffix' ? [0] : [];
      expect(result.outputs.map((o) => o.silentPayment.k).sort()).toEqual(expected);
    });
});

// These pre-existing synthetic block fixtures use externally supplied scan points
// and fabricated prevouts. Keep their pruning/accounting/replay contracts isolated;
// receiveInputs.test.ts exercises real input reconstruction and wallet admission.
vi.mock('sp-light-client-core/scanning', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sp-light-client-core/scanning')>();
  return {
    ...actual,
    ReceiveInputVerifier: class {
      async verify() {}
    },
  };
});

// These production-generated fixtures span the seven-day reuse boundary and
// include copied keys and fingerprint collisions. Local intents must not change
// the recovered output population when reuse exclusions remain enabled.
for (const test of oracle.cases.filter((test) => test.reuse && !test.cut)) {
  it(`pending intent with server reuse filtering: ${test.name}`, async () => {
    const scenario = input.scenarios.find((s) => s.name === test.scenario)!;
    const blocks = parseBinaryRangeFrame(read(`${test.name}.range`)).messages.map((bytes) => decodeLightBlock(bytes));
    const tx = Block.fromBuffer(raw(scenario.blocks[0])).transactions![1];
    const state = {
      ...setWalletKey(setNetwork(initialLightClientState, 'regtest'), wallet),
      transactions: [
        {
          id: 'pending',
          txid: tx.getId(),
          direction: 'sent' as const,
          amountSat: 0,
          labelId: 0,
          dateTime: '2026-01-01',
          rawTxHex: bytesToHex(tx.toBuffer()),
        },
      ],
    };
    const selected = pendingSyncProfile(state, {
      ...state.profile,
      fullOutputKeys: test.full_output_keys,
      cutthrough: true,
      cutthroughStart: 0,
    });
    expect(selected).toMatchObject({
      fullOutputKeys: test.full_output_keys,
      cutthrough: false,
      cutthroughStart: undefined,
    });
    const next = await prepareWalletPage(
      state,
      blocks,
      scanner(),
      verifiedBlockFetcher(async (light) => raw(scenario.blocks.find((b) => b.height === light.height)!)),
      new AbortController().signal,
    );
    expect(next.wallet.balanceSat).toBe(scenario.expected_balance_sat);
    expect(next.walletOutputs.map((o) => o.confirmedOutput!.vout)).toEqual(
      scenario.expected_outputs.map((o) => o.vout),
    );
    expect(next.transactions.find((row) => row.txid === tx.getId())?.blockHeight).toBe(blocks[0].height);
    expect(state.transactions[0].rawTxHex).toBe(bytesToHex(tx.toBuffer()));
  });
}
