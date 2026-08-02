import { Button, Card } from './ui';

const protocolDocsUrl = `${import.meta.env.BASE_URL}protocol/`;

export function LearnMorePage({ onBack }: { onBack: () => void }) {
  return (
    <article aria-labelledby="learn-title" className="space-y-5">
      <Card>
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-indigo-300">About the protocol</p>
        <h2 id="learn-title" className="mt-2 text-2xl font-semibold tracking-tight text-white">
          A light-client protocol demonstrated in your browser
        </h2>
        <p className="mt-3 text-sm leading-6 text-slate-300">
          SP Light Wallet is a working demonstration of our protocol for Bitcoin Silent Payments. The goal is to show
          how simple and lightweight private payment discovery can be: even a browser can run the client.
        </p>
        <p className="mt-3 text-sm leading-6 text-slate-300">
          The indexer prepares compact public scan data once for everyone. The wallet downloads that data and finds its
          own payments locally, without downloading every full block or handing its private scan key to a server. The
          protocol is not browser-specific; other wallets can use it too.
        </p>
      </Card>

      <Card title="Why Silent Payments?">
        <p className="text-sm leading-6 text-slate-300">
          Silent Payments let you publish one reusable payment address while senders derive fresh on-chain output keys.
          A receiver uses a private scan key to discover payments and a separate spending key to spend them. Unlike an
          ordinary address lookup, discovery requires information about the transaction inputs. This makes efficient
          scanning especially important for light wallets.
        </p>
      </Card>

      <Card
        title="How the moving parts work"
        subtitle="Public blockchain data flows toward the wallet; private scanning stays local."
      >
        <ol className="grid gap-3 sm:grid-cols-2">
          <li className="rounded-xl border border-slate-800 bg-slate-950/50 p-4">
            <h3 className="text-sm font-semibold text-indigo-200">1. Bitcoin Core</h3>
            <p className="mt-2 text-sm leading-6 text-slate-300">
              Supplies validated blockchain data and a current candidate block template from the mempool.
            </p>
          </li>
          <li className="rounded-xl border border-slate-800 bg-slate-950/50 p-4">
            <h3 className="text-sm font-semibold text-indigo-200">2. Indexer and archive</h3>
            <p className="mt-2 text-sm leading-6 text-slate-300">
              Extracts public Silent Payment tweaks, Taproot output keys and spend information once for all wallets.
              Recent blocks remain reorg-aware; mature blocks are stored in an immutable archive.
            </p>
          </li>
          <li className="rounded-xl border border-slate-800 bg-slate-950/50 p-4">
            <h3 className="text-sm font-semibold text-indigo-200">3. Light server</h3>
            <p className="mt-2 text-sm leading-6 text-slate-300">
              Serves compact block ranges, spend updates and a shared mempool template refreshed every 30 seconds. It
              does not need your private scan key or a list of your wallet outputs to produce these responses.
            </p>
          </li>
          <li className="rounded-xl border border-indigo-900 bg-indigo-950/30 p-4">
            <h3 className="text-sm font-semibold text-indigo-200">4. Wallet in your browser</h3>
            <p className="mt-2 text-sm leading-6 text-slate-300">
              Uses your scan key to match fingerprints locally. It downloads a full block only for a candidate receipt
              or a tracked output’s spend signal, then checks the exact output scripts or spending inputs.
            </p>
          </li>
        </ol>
      </Card>

      <Card title="How we reduce bandwidth">
        <ul className="list-disc space-y-3 pl-5 text-sm leading-6 text-slate-300">
          <li>
            The indexer shares one public tweak per retained eligible transaction, grouping tweaks by output count
            instead of repeating transaction metadata.
          </li>
          <li>
            Outputs are represented by four-byte fingerprints by default instead of 32-byte public keys. A fingerprint
            match is only a candidate, not proof of ownership.
          </li>
          <li>
            Compact output IDs and compressed spend lists track spentness. Cut-through can omit fully spent groups when
            appropriate for the scan, while preserving the earlier payment-counter links needed to find later outputs.
          </li>
          <li>
            Ordinary sync and replay skip full blocks with no receive or tracked spend match. The wallet does not
            request previous transactions to reconstruct the inputs of incoming payments.
          </li>
        </ul>
      </Card>

      <Card title="Privacy: what stays with you">
        <div className="space-y-3 text-sm leading-6 text-slate-300">
          <p>
            Our protocol keeps the private scan key on your device. In contrast, remote-scanning designs such as Frigate
            provide the scan key to the server for the scanning session, allowing it to discover your payments. Keeping
            the key local avoids that disclosure and lets the light server serve wallet-independent scan data.
          </p>
          <p>
            This does not guarantee anonymity. Providers can observe IP addresses, requested block ranges, timing and
            other requests. The wallet supports separately configured block providers to reduce direct correlation, but
            providers may still share an operator or observer. Broadcasting a payment can also reveal information.
          </p>
          <p>
            The wallet follows the connected light server, checks previous-hash linkage and warns if independent
            providers disagree. It checks proof of work on a sampled header every 100,000 scanned blocks by default
            (configurable in settings), and on every downloaded full block. Optional full header-chain verification
            checks contextual difficulty, timestamps and accumulated work from a trusted checkpoint. Sampled mode does
            not verify the intervening header chain. For example, scanning 215,000 mainnet blocks checks two sampled
            headers at the default interval, chosen only from the pages crossing each interval. If every responding
            provider disagrees at a sample, a saved dashboard warning remains until a rescan or reset. Downloaded bodies
            must match their transaction commitments.
          </p>
          <p>
            The wallet trusts the light server to supply correct scan points and complete key-path spend records.
            Incorrect or omitted data can hide payments, cause incorrect receive claims or leave the available balance
            overstated. An optional independent receive audit downloads selected blocks and their previous transactions;
            it does not change wallet balances or prove complete history. This prototype is not a full Bitcoin node.
          </p>
        </div>
      </Card>

      <Card title="What the wallet downloads and keeps">
        <p className="text-sm leading-6 text-slate-300">
          The wallet downloads compact light blocks from its connected server and occasional headers from independent
          providers by default. It downloads full blocks only for a receive candidate or tracked spend match (or to
          recheck a previously known creation during recovery). Ordinary sync never requests previous transactions.
        </p>
        <p className="mt-3 text-sm leading-6 text-slate-300">
          Standard sync keeps the cursor and ten accounting boundaries, not raw headers or historical block bodies.
          Optional full verification retains ten recent headers and a rolling checkpoint; its initial gap saves progress
          every 100 headers. Full mode defaults to Taproot activation on mainnet, or a trusted Core retarget boundary
          chosen at setup. Enabling full mode after scanning requires replay. Both modes discard processed light pages
          and full blocks. Shallow reorganizations roll back locally; deeper ones trigger a replay notice. Receives
          become available at three confirmations. Mined spends make the affected coins unavailable immediately.
        </p>
      </Card>

      <Card title="Build your own client">
        <p className="text-sm leading-6 text-slate-300">
          The protocol is open to other wallets. Read the integration guide and static API reference together to learn
          how to request light data, match outputs locally and decide when to download a full block.
        </p>
        <div className="mt-4">
          <a
            className="text-sm text-indigo-300 underline underline-offset-4"
            href={`${protocolDocsUrl}reference.html`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Read the protocol documentation (opens in a new tab)
          </a>
        </div>
      </Card>

      <Card title="Explore the demo">
        <p className="text-sm leading-6 text-slate-300">
          The wallet itself demonstrates the protocol with real Bitcoin data when connected to a light server. Demo mode
          uses example balances and transactions so you can explore the interface without your own keys or funds. The
          example data is not a live synchronization benchmark.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-4">
          <Button type="button" onClick={onBack}>
            Back to wallet
          </Button>
          <a className="text-sm text-indigo-300 underline underline-offset-4" href="https://bips.dev/352/">
            BIP352 specification
          </a>
          <a
            className="text-sm text-indigo-300 underline underline-offset-4"
            href="https://github.com/sparrowwallet/frigate"
          >
            Frigate scanning design
          </a>
        </div>
      </Card>
    </article>
  );
}
