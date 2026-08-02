// The host explicitly supplies tiny-secp256k1; no signer or network is created here.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createBip375Plan,
  acceptCompletedBip375,
  bip375Transaction,
  verifyPlannedSignedTransaction,
  initializeSpendingEcc,
} from '@silent-payments/wallet/spending';

/** The request contains public recipients, verified prevouts and public m=0 change keys. */
export function planOfflineSpend(request) {
  const plan = createBip375Plan(request.args, request.context);
  // Export only prevout data needed to bind the external signer response.
  // Do not serialize host coin objects, which can contain private key material.
  return {
    ...plan,
    selectedUtxos: plan.selectedUtxos.map(({ id, txid, vout, valueSat, scriptPubKey, confirmed, labelId }) => ({
      id,
      txid,
      vout,
      valueSat,
      scriptPubKey,
      confirmed,
      labelId,
    })),
  };
}

/** Frozen intent must come from trusted local storage. No ownership or best-chain claim. */
export function acceptOfflinePsbt(original, signedPsbt, verifySchnorr) {
  const completed = acceptCompletedBip375(signedPsbt, original);
  const tx = bip375Transaction(completed, true);
  const verified = verifyPlannedSignedTransaction(tx.toHex(), completed, completed.selectedUtxos, verifySchnorr);
  return { rawTxHex: verified.toHex(), txid: verified.getId(), feeSat: completed.feeSat };
}

async function main(args) {
  const [mode, input, responseOrOutput, output] = args;
  if (!((mode === 'plan' && args.length === 3) || (mode === 'accept' && args.length === 4))) {
    throw new Error('Usage: offline-psbt.mjs plan request.json plan.json | accept plan.json signed.psbt result.json');
  }
  // Host initialization is explicit. The reusable core does not import this adapter.
  const ecc = await import('tiny-secp256k1');
  initializeSpendingEcc(ecc);
  const state = JSON.parse(await readFile(input, 'utf8'));
  let result, destination;
  if (mode === 'plan') {
    result = planOfflineSpend(state);
    destination = responseOrOutput;
  } else if (mode === 'accept') {
    result = acceptOfflinePsbt(state, (await readFile(responseOrOutput, 'utf8')).trim(), ecc.verifySchnorr);
    destination = output;
  }

  await writeFile(destination, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
