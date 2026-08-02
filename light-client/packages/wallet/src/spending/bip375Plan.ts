import type { WalletSpendableUtxo } from '../accounting/types.js';
import { address, Transaction } from 'bitcoinjs-lib';
import { Point, pointFromCompressed } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes, concatBytes } from '@bitcoindata/common';
import { bitcoinNetwork } from 'sp-light-client-core/network';
import { decodeSilentPaymentAddress } from './address.js';
import { createUnsignedPsbtPlan, type CreatePsbtArgs, type PaymentRecipient, type UnsignedPsbtPlan } from './psbt.js';
import {
  parsePsbtEnvelope,
  psbtToBase64,
  readUint32LE,
  type PsbtEnvelope,
  type PsbtKeyValue,
  type PsbtMapSummary,
} from './psbtBinary.js';
import { validateBip375Psbt } from './bip375Validation.js';

const empty = new Uint8Array();
export const psbtEntry = (keyType: number, value: Uint8Array, keyData = empty): PsbtKeyValue => ({
  keyType,
  keyData,
  value,
});
const map = (entries: PsbtKeyValue[]): PsbtMapSummary => ({ entries, duplicateKeys: [] });
export function uintLE(value: number | bigint, size: number): Uint8Array {
  let n = BigInt(value);
  const bytes = new Uint8Array(size);
  if (n < 0n || n >= 1n << BigInt(size * 8)) throw new Error('PSBT integer out of bounds');
  for (let i = 0; i < size; i++) {
    bytes[i] = Number(n & 255n);
    n >>= 8n;
  }
  return bytes;
}
function compact(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0 || n > 500000) throw new Error('PSBT length out of bounds');
  return n < 253
    ? new Uint8Array([n])
    : n <= 65535
      ? concatBytes(new Uint8Array([253]), uintLE(n, 2))
      : concatBytes(new Uint8Array([254]), uintLE(n, 4));
}
export function serializeBip375(envelope: PsbtEnvelope): string {
  const chunks: Uint8Array[] = [new Uint8Array([0x70, 0x73, 0x62, 0x74, 0xff])];
  for (const m of [envelope.globalMap, ...envelope.inputMaps, ...envelope.outputMaps]) {
    const keys = new Set<string>();
    for (const e of m.entries) {
      const key = concatBytes(new Uint8Array([e.keyType]), e.keyData),
        id = bytesToHex(key);
      if (keys.has(id)) throw new Error('Duplicate PSBT key');
      keys.add(id);
      chunks.push(compact(key.length), key, compact(e.value.length), e.value);
    }
    chunks.push(new Uint8Array([0]));
  }
  const bytes = concatBytes(...chunks);
  if (bytes.length > 500000) throw new Error('PSBT byte limit exceeded');
  return psbtToBase64(bytes);
}
function value(m: PsbtMapSummary, type: number, size?: number): Uint8Array {
  const e = m.entries.find((e) => e.keyType === type && !e.keyData.length);
  if (!e || (size != null && e.value.length !== size)) throw new Error('Missing or malformed PSBT field');
  return e.value;
}
export function optionalPsbtValue(m: PsbtMapSummary, type: number): string | undefined {
  const e = m.entries.find((e) => e.keyType === type && !e.keyData.length);
  return e && bytesToHex(e.value);
}

/** Re-sign existing scripts without changing the inputs or deriving new SP destinations. */
export function createFrozenScriptPlan(
  tx: Transaction,
  coins: WalletSpendableUtxo[],
  network: string,
): UnsignedPsbtPlan {
  if (
    tx.version !== 2 ||
    tx.locktime !== 0 ||
    !coins.length ||
    coins.length > 100 ||
    !tx.outs.length ||
    tx.outs.length > 100 ||
    tx.ins.length !== coins.length
  )
    throw new Error('Invalid frozen transaction bounds');
  tx.ins.forEach((input, i) => {
    if (
      bytesToHex(input.hash.slice().reverse()) !== coins[i].txid ||
      input.index !== coins[i].vout ||
      input.sequence !== 0xfffffffd ||
      input.script.length
    )
      throw new Error('Frozen input metadata changed');
  });
  const outputs = tx.outs.map((o) => ({ amountSat: Number(o.value), scriptPubKey: bytesToHex(o.script) }));
  const feeSat = coins.reduce((s, c) => s + c.valueSat, 0) - outputs.reduce((s, o) => s + o.amountSat, 0);
  if (!Number.isSafeInteger(feeSat) || feeSat <= 0) throw new Error('Invalid frozen transaction fee');
  const e: PsbtEnvelope = {
    version: 2,
    isV2: true,
    hasUnsignedTx: false,
    inputCount: coins.length,
    outputCount: outputs.length,
    issues: [],
    globalMap: map([
      psbtEntry(0xfb, uintLE(2, 4)),
      psbtEntry(0x02, uintLE(2, 4)),
      psbtEntry(0x03, uintLE(0, 4)),
      psbtEntry(0x04, compact(coins.length)),
      psbtEntry(0x05, compact(outputs.length)),
      psbtEntry(0x06, new Uint8Array([0])),
    ]),
    inputMaps: coins.map((c) =>
      map([
        psbtEntry(0x0e, hexToBytes(c.txid).reverse()),
        psbtEntry(0x0f, uintLE(c.vout, 4)),
        psbtEntry(0x10, uintLE(0xfffffffd, 4)),
        psbtEntry(0x01, concatBytes(uintLE(c.valueSat, 8), compact(34), hexToBytes(c.scriptPubKey))),
        psbtEntry(0x03, uintLE(1, 4)),
      ]),
    ),
    outputMaps: outputs.map((o) =>
      map([psbtEntry(0x03, uintLE(o.amountSat, 8)), psbtEntry(0x04, hexToBytes(o.scriptPubKey))]),
    ),
  };
  return {
    network,
    psbtBase64: serializeBip375(e),
    expectedOutputs: outputs,
    selectedUtxos: coins,
    feeSat,
    psbtVersion: 2,
    containsSilentPaymentOutputs: false,
    changeSat: 0,
  };
}

/** Current, frozen-input PSBTv2. Incomplete SP scripts are omitted, never placeholders on wire. */
export interface Bip375PlanContext {
  network: string;
  /** Public scan and m=0 labeled spend key, computed/verified by the host. */
  change: { scanPublicKey: string; spendPublicKey: string };
}
export function createBip375Plan<P extends PaymentRecipient>(
  args: CreatePsbtArgs<P>,
  context: Bip375PlanContext,
): UnsignedPsbtPlan {
  const scan = hexToBytes(context.change.scanPublicKey),
    spend = hexToBytes(context.change.spendPublicKey);
  pointFromCompressed(scan);
  pointFromCompressed(spend);
  const changeInfo = bytesToHex(concatBytes(scan, spend));
  const network = bitcoinNetwork(context.network);
  const surrogate = address.fromOutputScript(
    hexToBytes('5120' + bytesToHex(Point.BASE.toBytes(true).subarray(1))),
    network,
  );
  const infos = args.payments.map((p) => {
    if (!/^(sp|tsp)1/i.test(p.address)) return undefined;
    const code = decodeSilentPaymentAddress(p.address, context.network);
    return code.scanPublicKey + code.spendPublicKey;
  });
  // Reuse bounded coin selection/fee accounting; surrogate scripts are replaced below before export.
  const base = createUnsignedPsbtPlan({
    ...args,
    networkName: context.network,
    changeAddress: surrogate,
    payments: args.payments.map((p, i) => (infos[i] ? { ...p, address: surrogate } : p)),
  });
  const outputs = base.expectedOutputs.map((o, i) => {
    const isChange = i === args.payments.length,
      info = isChange ? changeInfo : infos[i];
    return {
      ...o,
      address: isChange ? undefined : args.payments[i].address,
      scriptPubKey: info ? '' : o.scriptPubKey,
      silentPaymentInfo: info,
      silentPaymentLabel: isChange ? 0 : undefined,
    };
  });
  const plan: UnsignedPsbtPlan = {
    ...base,
    psbtVersion: 2,
    containsSilentPaymentOutputs: outputs.some((o) => o.silentPaymentInfo),
    expectedOutputs: outputs,
  };
  const envelope: PsbtEnvelope = {
    version: 2,
    isV2: true,
    hasUnsignedTx: false,
    inputCount: base.selectedUtxos.length,
    outputCount: outputs.length,
    issues: [],
    globalMap: map([
      psbtEntry(0xfb, uintLE(2, 4)),
      psbtEntry(0x02, uintLE(2, 4)),
      psbtEntry(0x03, uintLE(0, 4)),
      psbtEntry(0x04, compact(base.selectedUtxos.length)),
      psbtEntry(0x05, compact(outputs.length)),
      psbtEntry(0x06, new Uint8Array([0])),
    ]),
    inputMaps: base.selectedUtxos.map((c) =>
      map([
        psbtEntry(0x0e, hexToBytes(c.txid).reverse()),
        psbtEntry(0x0f, uintLE(c.vout, 4)),
        psbtEntry(0x10, uintLE(0xfffffffd, 4)),
        psbtEntry(0x01, concatBytes(uintLE(c.valueSat, 8), compact(34), hexToBytes(c.scriptPubKey))),
        psbtEntry(0x03, uintLE(1, 4)),
      ]),
    ),
    outputMaps: outputs.map((o) =>
      map([
        psbtEntry(0x03, uintLE(o.amountSat, 8)),
        ...(o.silentPaymentInfo
          ? [psbtEntry(0x09, hexToBytes(o.silentPaymentInfo))]
          : [psbtEntry(0x04, hexToBytes(o.scriptPubKey))]),
        ...(o.silentPaymentLabel != null ? [psbtEntry(0x0a, uintLE(o.silentPaymentLabel, 4))] : []),
      ]),
    ),
  };
  plan.psbtBase64 = serializeBip375(envelope);
  if (validateBip375Psbt(plan.psbtBase64).errors.length) throw new Error('Invalid constructed BIP375 PSBT');
  return plan;
}

/** Signing/extraction accepts only our bounded key-path profile; metadata cannot change its frozen intent. */
export function checkedBip375Envelope(text: string, plan: UnsignedPsbtPlan): PsbtEnvelope {
  if (text.length > 1_000_000) throw new Error('PSBT byte limit exceeded');
  const e = parsePsbtEnvelope(text, { maxBytes: 500000, maxInputs: 100, maxOutputs: 100 });
  if (
    e.version !== 2 ||
    e.issues.length ||
    e.inputMaps.length !== plan.selectedUtxos.length ||
    e.outputMaps.length !== plan.expectedOutputs.length ||
    e.inputMaps.length > 100 ||
    e.outputMaps.length > 100 ||
    [e.globalMap, ...e.inputMaps, ...e.outputMaps].some((m) => m.duplicateKeys.length)
  )
    throw new Error('Invalid BIP375 envelope');
  const allowedScanKeys = new Set(
    plan.expectedOutputs.flatMap((o) => (o.silentPaymentInfo ? [o.silentPaymentInfo.slice(0, 66)] : [])),
  );
  let proofCount = 0,
    shareCount = 0;
  const profile = (m: PsbtMapSummary, plain: number[], keyed: number[]) => {
    for (const x of m.entries) {
      if (
        x.keyData.length
          ? !keyed.includes(x.keyType) || x.keyData.length !== 33 || !allowedScanKeys.has(bytesToHex(x.keyData))
          : !plain.includes(x.keyType)
      )
        throw new Error('Unsupported BIP375 field');
      if ([0x08, 0x1e].includes(x.keyType) && x.keyData.length && ++proofCount > 128)
        throw new Error('BIP375 proof work limit exceeded');
      if ([0x07, 0x1d].includes(x.keyType) && ++shareCount > 128) throw new Error('BIP375 share work limit exceeded');
    }
  };
  profile(e.globalMap, [0xfb, 0x02, 0x03, 0x04, 0x05, 0x06], [0x07, 0x08]);
  if (
    readUint32LE(value(e.globalMap, 0xfb, 4), 0) !== 2 ||
    readUint32LE(value(e.globalMap, 0x02, 4), 0) !== 2 ||
    readUint32LE(value(e.globalMap, 0x03, 4), 0) !== 0 ||
    value(e.globalMap, 0x06, 1)[0] !== 0
  )
    throw new Error('BIP375 transaction changed');
  e.inputMaps.forEach((m, i) => {
    profile(m, [0x01, 0x03, 0x08, 0x0e, 0x0f, 0x10, 0x13], [0x1d, 0x1e]);
    const c = plan.selectedUtxos[i];
    if (
      bytesToHex(value(m, 0x0e, 32).slice().reverse()) !== c.txid ||
      readUint32LE(value(m, 0x0f, 4), 0) !== c.vout ||
      readUint32LE(value(m, 0x10, 4), 0) !== 0xfffffffd ||
      readUint32LE(value(m, 0x03, 4), 0) !== 1 ||
      bytesToHex(value(m, 0x01)) !==
        bytesToHex(concatBytes(uintLE(c.valueSat, 8), compact(34), hexToBytes(c.scriptPubKey)))
    )
      throw new Error('BIP375 input metadata changed');
  });
  e.outputMaps.forEach((m, i) => {
    profile(m, [0x03, 0x04, 0x09, 0x0a], []);
    const o = plan.expectedOutputs[i];
    if (
      bytesToHex(value(m, 0x03, 8)) !== bytesToHex(uintLE(o.amountSat, 8)) ||
      optionalPsbtValue(m, 0x09) !== o.silentPaymentInfo ||
      optionalPsbtValue(m, 0x0a) !==
        (o.silentPaymentLabel == null ? undefined : bytesToHex(uintLE(o.silentPaymentLabel, 4))) ||
      (o.scriptPubKey && optionalPsbtValue(m, 0x04) !== o.scriptPubKey)
    )
      throw new Error('BIP375 recipient, change or amount changed');
  });
  return e;
}

export function acceptCompletedBip375(text: string, original: UnsignedPsbtPlan): UnsignedPsbtPlan {
  const e = checkedBip375Envelope(text, original),
    check = validateBip375Psbt(text);
  if (
    check.errors.length ||
    check.inProgress ||
    check.verifiedOutputScripts !== original.expectedOutputs.filter((o) => o.silentPaymentInfo).length
  )
    throw new Error(`Incomplete or invalid BIP375 derivation: ${check.errors.join(' ')}`);
  return {
    ...original,
    psbtBase64: psbtToBase64(text),
    expectedOutputs: original.expectedOutputs.map((o, i) => ({
      ...o,
      scriptPubKey: bytesToHex(value(e.outputMaps[i], 0x04)),
    })),
  };
}

export function bip375Transaction(plan: UnsignedPsbtPlan, signed = false): Transaction {
  const complete = acceptCompletedBip375(plan.psbtBase64, plan),
    e = checkedBip375Envelope(complete.psbtBase64, complete),
    tx = new Transaction();
  tx.version = 2;
  e.inputMaps.forEach((m, i) => {
    tx.addInput(value(m, 0x0e, 32), readUint32LE(value(m, 0x0f, 4), 0), 0xfffffffd);
    if (signed) {
      const sig = optionalPsbtValue(m, 0x13),
        final = optionalPsbtValue(m, 0x08);
      // This wallet supports exactly one key-path ALL signature, without annex/script path.
      if ((sig != null) === (final != null)) throw new Error('Missing or ambiguous BIP375 signature');
      const witness = hexToBytes(sig ?? final!.slice(4));
      if (final != null && (final.length !== 134 || !final.startsWith('0141')))
        throw new Error('Invalid BIP375 final witness');
      if (witness.length !== 65 || witness[64] !== 1) throw new Error('BIP375 requires SIGHASH_ALL');
      tx.setWitness(i, [witness]);
    }
  });
  complete.expectedOutputs.forEach((o) => tx.addOutput(hexToBytes(o.scriptPubKey), BigInt(o.amountSat)));
  return tx;
}
