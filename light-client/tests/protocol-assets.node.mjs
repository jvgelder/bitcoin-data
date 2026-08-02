import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const files = ['WALLET-INTEGRATION.md', 'openapi.json', 'light.capnp', 'reference.html'];
const publicFile = (name) => new URL(`../public/protocol/${name}`, import.meta.url);

if (process.argv.includes('--dist')) {
  for (const name of files) {
    assert.deepEqual(
      await readFile(new URL(`../dist/protocol/${name}`, import.meta.url)),
      await readFile(publicFile(name)),
    );
  }
  console.log('Production protocol documentation matches static source files');
} else {
  const { createServer } = await import('vite');
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    base: '/wallet/',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 5174, strictPort: false },
  });
  try {
    await server.listen();
    const address = server.httpServer.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}/wallet/`;
    const module = await fetch(`${origin}src/ui/LearnMorePage.tsx`);
    assert.equal(module.status, 200);
    assert.match(module.headers.get('content-type') ?? '', /javascript/);
    const source = await module.text();
    assert.ok(source.includes('reference.html'), 'Missing Learn more documentation link');
    for (const name of files) {
      const response = await fetch(`${origin}protocol/${name}`);
      assert.equal(response.status, 200);
      if (name === 'reference.html') assert.match(response.headers.get('content-type') ?? '', /text\/html/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(publicFile(name)));
    }
    console.log('Learn more module and protocol documentation load from Vite under a subpath');
  } finally {
    await server.close();
  }
}
