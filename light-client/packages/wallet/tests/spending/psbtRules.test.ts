import { describe, expect, it } from 'vitest';
import { Transaction } from 'bitcoinjs-lib';
import {
  checkCombinerRules,
  checkFinalizerRules,
  checkPsbtValidityRules,
  checkSignerRules,
  parsePsbtEnvelope,
  validateBip375Psbt,
  LOCKTIME_THRESHOLD,
  PSBT_GLOBAL_FALLBACK_LOCKTIME,
  PSBT_GLOBAL_INPUT_COUNT,
  PSBT_GLOBAL_OUTPUT_COUNT,
  PSBT_GLOBAL_TX_MODIFIABLE,
  PSBT_GLOBAL_TX_VERSION,
  PSBT_GLOBAL_VERSION,
  PSBT_IN_FINAL_SCRIPTWITNESS,
  PSBT_IN_NON_WITNESS_UTXO,
  PSBT_IN_OUTPUT_INDEX,
  PSBT_IN_PARTIAL_SIG,
  PSBT_IN_PREVIOUS_TXID,
  PSBT_IN_REDEEM_SCRIPT,
  PSBT_IN_REQUIRED_HEIGHT_LOCKTIME,
  PSBT_IN_REQUIRED_TIME_LOCKTIME,
  PSBT_IN_SIGHASH_TYPE,
  PSBT_IN_SP_SPEND_BIP32_DERIVATION,
  PSBT_IN_SP_TWEAK,
  PSBT_IN_TAP_KEY_SIG,
  PSBT_IN_WITNESS_SCRIPT,
  PSBT_IN_WITNESS_UTXO,
  PSBT_OUT_AMOUNT,
  PSBT_OUT_SCRIPT,
  PSBT_OUT_SP_V0_INFO,
  PSBT_MAGIC_BYTES,
  SCHNORR_SIGNATURE_BYTES,
  SIGHASH_ALL,
  SIGHASH_SINGLE,
  TX_MODIFIABLE_INPUTS,
  TX_MODIFIABLE_OUTPUTS,
  type PsbtRuleViolation,
} from '@silent-payments/wallet/spending';
import { Point, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { concatBytes } from '@bitcoindata/common';
import { sha256 } from 'sp-light-client-core/hash';

type Field = [type: number, keyData: Uint8Array, value: Uint8Array];
interface Psbt {
  global: Field[];
  inputs: Field[][];
  outputs: Field[][];
}

const NONE = new Uint8Array(0);
const AMOUNT_SAT = 10_000n;
const SPEND_SCALAR = 7n,
  TWEAK_SCALAR = 5n;
const SPEND_KEY = Point.BASE.multiply(SPEND_SCALAR).toBytes(true);
const TWEAK = scalarToBytes32(TWEAK_SCALAR);
const OUTPUT_KEY = Point.BASE.multiply(SPEND_SCALAR + TWEAK_SCALAR)
  .toBytes(true)
  .subarray(1);
const P2TR = concatBytes(Uint8Array.of(0x51, 0x20), OUTPUT_KEY);
const P2PKH = concatBytes(Uint8Array.of(0x76, 0xa9, 0x14), new Uint8Array(20), Uint8Array.of(0x88, 0xac));

const u32 = (value: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value, true);
  return b;
};
const i64 = (value: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, value, true);
  return b;
};
const compact = (n: number) =>
  n < 0xfd ? Uint8Array.of(n) : concatBytes(Uint8Array.of(0xfd), Uint8Array.of(n & 0xff, n >> 8));
const txOut = (amount: bigint, script: Uint8Array) => concatBytes(i64(amount), compact(script.length), script);
const keyless = (type: number, value: Uint8Array): Field => [type, NONE, value];
const schnorr = (sighash?: number) =>
  sighash == null
    ? new Uint8Array(SCHNORR_SIGNATURE_BYTES).fill(1)
    : concatBytes(new Uint8Array(SCHNORR_SIGNATURE_BYTES).fill(1), Uint8Array.of(sighash));

function serialize(psbt: Psbt): Uint8Array {
  const map = (fields: Field[]) =>
    concatBytes(
      ...fields.flatMap(([type, keyData, value]) => {
        const key = concatBytes(Uint8Array.of(type), keyData);
        return [compact(key.length), key, compact(value.length), value];
      }),
      Uint8Array.of(0),
    );
  return concatBytes(PSBT_MAGIC_BYTES, map(psbt.global), ...psbt.inputs.map(map), ...psbt.outputs.map(map));
}

function input(index: number, spent = P2TR, extra: Field[] = []): Field[] {
  return [
    keyless(PSBT_IN_PREVIOUS_TXID, new Uint8Array(32).fill(index + 1)),
    keyless(PSBT_IN_OUTPUT_INDEX, u32(0)),
    keyless(PSBT_IN_WITNESS_UTXO, txOut(AMOUNT_SAT, spent)),
    ...extra,
  ];
}
function psbtV2(
  inputs: Field[][],
  outputs: Field[][] = [[keyless(PSBT_OUT_AMOUNT, i64(AMOUNT_SAT)), keyless(PSBT_OUT_SCRIPT, P2TR)]],
  global: Field[] = [],
): Psbt {
  return {
    inputs,
    outputs,
    global: [
      keyless(PSBT_GLOBAL_VERSION, u32(2)),
      keyless(PSBT_GLOBAL_TX_VERSION, u32(2)),
      keyless(PSBT_GLOBAL_INPUT_COUNT, compact(inputs.length)),
      keyless(PSBT_GLOBAL_OUTPUT_COUNT, compact(outputs.length)),
      ...global,
    ],
  };
}
const envelope = (psbt: Psbt) => parsePsbtEnvelope(serialize(psbt));
const rules = (violations: PsbtRuleViolation[]) => violations.map((v) => v.rule);

describe('PSBT validity rules', () => {
  it('accepts a plain v2 PSBT', () => {
    expect(checkPsbtValidityRules(envelope(psbtV2([input(0)])))).toEqual([]);
  });

  it('I03/I04: required lock times are in range', () => {
    expect(
      rules(
        checkPsbtValidityRules(
          envelope(psbtV2([input(0, P2TR, [keyless(PSBT_IN_REQUIRED_TIME_LOCKTIME, u32(LOCKTIME_THRESHOLD - 1))])])),
        ),
      ),
    ).toEqual(['I03']);
    expect(
      rules(
        checkPsbtValidityRules(envelope(psbtV2([input(0, P2TR, [keyless(PSBT_IN_REQUIRED_HEIGHT_LOCKTIME, u32(0))])]))),
      ),
    ).toEqual(['I04']);
    expect(
      rules(
        checkPsbtValidityRules(
          envelope(psbtV2([input(0, P2TR, [keyless(PSBT_IN_REQUIRED_HEIGHT_LOCKTIME, u32(LOCKTIME_THRESHOLD))])])),
        ),
      ),
    ).toEqual(['I04']);
    expect(
      checkPsbtValidityRules(
        envelope(psbtV2([input(0, P2TR, [keyless(PSBT_IN_REQUIRED_TIME_LOCKTIME, u32(LOCKTIME_THRESHOLD))])])),
      ),
    ).toEqual([]);
  });

  it('T01: inputs must share a lock time type', () => {
    const time = input(0, P2TR, [keyless(PSBT_IN_REQUIRED_TIME_LOCKTIME, u32(LOCKTIME_THRESHOLD))]);
    const height = input(1, P2TR, [keyless(PSBT_IN_REQUIRED_HEIGHT_LOCKTIME, u32(1))]);
    const both = input(1, P2TR, [
      keyless(PSBT_IN_REQUIRED_TIME_LOCKTIME, u32(LOCKTIME_THRESHOLD)),
      keyless(PSBT_IN_REQUIRED_HEIGHT_LOCKTIME, u32(1)),
    ]);
    expect(rules(checkPsbtValidityRules(envelope(psbtV2([time, height]))))).toEqual(['T01']);
    expect(checkPsbtValidityRules(envelope(psbtV2([time, both])))).toEqual([]);
  });

  it('T02/T03/T04: TX_MODIFIABLE agrees with signature sighash types', () => {
    const signed = (sig: Uint8Array, flags: number) =>
      psbtV2([input(0, P2TR, [keyless(PSBT_IN_TAP_KEY_SIG, sig)])], undefined, [
        keyless(PSBT_GLOBAL_TX_MODIFIABLE, Uint8Array.of(flags)),
      ]);
    expect(rules(checkPsbtValidityRules(envelope(signed(schnorr(), TX_MODIFIABLE_INPUTS))))).toEqual(['T02']);
    expect(rules(checkPsbtValidityRules(envelope(signed(schnorr(), TX_MODIFIABLE_OUTPUTS))))).toEqual(['T03']);
    expect(rules(checkPsbtValidityRules(envelope(signed(schnorr(SIGHASH_SINGLE), 0))))).toEqual(['T04']);
    expect(checkPsbtValidityRules(envelope(signed(schnorr(), 0)))).toEqual([]);
  });

  it('P15: no signature before every silent payment script is set', () => {
    const info = concatBytes(Point.BASE.multiply(2n).toBytes(true), Point.BASE.multiply(3n).toBytes(true));
    const spOutput = [keyless(PSBT_OUT_AMOUNT, i64(AMOUNT_SAT)), keyless(PSBT_OUT_SP_V0_INFO, info)];
    const signed = psbtV2([input(0, P2TR, [keyless(PSBT_IN_TAP_KEY_SIG, schnorr(SIGHASH_ALL))])], [spOutput]);
    expect(rules(checkPsbtValidityRules(envelope(signed)))).toEqual(['P15']);
    expect(validateBip375Psbt(serialize(signed)).errors.some((error) => error.startsWith('[P15]'))).toBe(true);
    expect(checkPsbtValidityRules(envelope(psbtV2([input(0)], [spOutput])))).toEqual([]);
  });

  it('R01–R04: silent payment spending fields', () => {
    const tweak = keyless(PSBT_IN_SP_TWEAK, TWEAK);
    const spendKey: Field = [PSBT_IN_SP_SPEND_BIP32_DERIVATION, SPEND_KEY, u32(0)];
    expect(checkPsbtValidityRules(envelope(psbtV2([input(0, P2TR, [tweak, spendKey])])))).toEqual([]);
    expect(
      rules(
        checkPsbtValidityRules(
          envelope(psbtV2([input(0, P2TR, [tweak, keyless(PSBT_IN_FINAL_SCRIPTWITNESS, Uint8Array.of(0))])])),
        ),
      ),
    ).toEqual(['R01']);
    expect(rules(checkPsbtValidityRules(envelope(psbtV2([input(0, P2TR, [spendKey])]))))).toEqual(['R02']);
    expect(rules(checkPsbtValidityRules(envelope(psbtV2([input(0, P2PKH, [tweak])]))))).toEqual(['R03']);
    const wrongKey: Field = [
      PSBT_IN_SP_SPEND_BIP32_DERIVATION,
      Point.BASE.multiply(SPEND_SCALAR + 1n).toBytes(true),
      u32(0),
    ];
    expect(rules(checkPsbtValidityRules(envelope(psbtV2([input(0, P2TR, [tweak, wrongKey])]))))).toEqual(['R04']);
  });
});

describe('PSBT role rules', () => {
  it('S01: non-witness UTXO matches the previous txid and index', () => {
    const parent = new Transaction();
    parent.addInput(new Uint8Array(32), 0);
    parent.addOutput(P2PKH, AMOUNT_SAT);
    const spending = (txid: Uint8Array, vout: number): Field[] => [
      keyless(PSBT_IN_PREVIOUS_TXID, txid),
      keyless(PSBT_IN_OUTPUT_INDEX, u32(vout)),
      keyless(PSBT_IN_NON_WITNESS_UTXO, parent.toBuffer()),
    ];
    expect(checkSignerRules(envelope(psbtV2([spending(parent.getHash(), 0)])))).toEqual([]);
    expect(rules(checkSignerRules(envelope(psbtV2([spending(new Uint8Array(32), 0)]))))).toEqual(['S01']);
    expect(rules(checkSignerRules(envelope(psbtV2([spending(parent.getHash(), 1)]))))).toEqual(['S01']);
  });

  it('S02/S03/S04: witness UTXO, redeemScript and witnessScript commitments', () => {
    expect(rules(checkSignerRules(envelope(psbtV2([input(0, P2PKH)]))))).toEqual(['S02']);
    const witnessScript = Uint8Array.of(0x51);
    const p2wsh = concatBytes(Uint8Array.of(0x00, 0x20), sha256(witnessScript));
    expect(
      checkSignerRules(envelope(psbtV2([input(0, p2wsh, [keyless(PSBT_IN_WITNESS_SCRIPT, witnessScript)])]))),
    ).toEqual([]);
    expect(
      rules(
        checkSignerRules(envelope(psbtV2([input(0, p2wsh, [keyless(PSBT_IN_WITNESS_SCRIPT, Uint8Array.of(0x52))])]))),
      ),
    ).toEqual(['S04']);
    const p2sh = concatBytes(Uint8Array.of(0xa9, 0x14), new Uint8Array(20), Uint8Array.of(0x87));
    expect(
      rules(checkSignerRules(envelope(psbtV2([input(0, p2sh, [keyless(PSBT_IN_REDEEM_SCRIPT, p2wsh)])])))),
    ).toEqual(['S03']);
  });

  it('N01/N02: finalizer checks', () => {
    const typed = input(0, P2TR, [
      keyless(PSBT_IN_SIGHASH_TYPE, u32(SIGHASH_ALL)),
      keyless(PSBT_IN_TAP_KEY_SIG, schnorr()),
    ]);
    expect(rules(checkFinalizerRules(envelope(psbtV2([typed]))))).toEqual(['N01']);
    expect(rules(checkFinalizerRules(envelope(psbtV2([input(0, P2TR, [keyless(PSBT_IN_SP_TWEAK, TWEAK)])]))))).toEqual([
      'N02',
    ]);
    expect(
      checkFinalizerRules(
        envelope(psbtV2([input(0, P2TR, [keyless(PSBT_IN_SP_TWEAK, TWEAK), keyless(PSBT_IN_TAP_KEY_SIG, schnorr())])])),
      ),
    ).toEqual([]);
  });

  it('C01–C03: a combined PSBT keeps every key and adds nothing', () => {
    const sigA: Field = [PSBT_IN_PARTIAL_SIG, Point.BASE.multiply(2n).toBytes(true), Uint8Array.of(1)];
    const sigB: Field = [PSBT_IN_PARTIAL_SIG, Point.BASE.multiply(3n).toBytes(true), Uint8Array.of(1)];
    const a = serialize(psbtV2([input(0, P2TR, [sigA])])),
      b = serialize(psbtV2([input(0, P2TR, [sigB])]));
    expect(checkCombinerRules([a, b], serialize(psbtV2([input(0, P2TR, [sigA, sigB])])))).toEqual([]);
    expect(rules(checkCombinerRules([a, b], serialize(psbtV2([input(0, P2TR, [sigA])]))))).toEqual(['C02']);
    const extra: Field = [PSBT_IN_PARTIAL_SIG, Point.BASE.multiply(4n).toBytes(true), Uint8Array.of(1)];
    expect(rules(checkCombinerRules([a, b], serialize(psbtV2([input(0, P2TR, [sigA, sigB, extra])]))))).toEqual([
      'C03',
    ]);
    const otherTx = serialize(psbtV2([input(0)], undefined, [keyless(PSBT_GLOBAL_FALLBACK_LOCKTIME, u32(1))]));
    expect(rules(checkCombinerRules([a, otherTx], serialize(psbtV2([input(0, P2TR, [sigA])]))))).toEqual(['C01']);
  });
});
