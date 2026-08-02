import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../', import.meta.url));
const packages = new Map();
const allowed = {
  '@bitcoindata/common': [],
  'bitcoin-headers': ['@bitcoindata/common', 'bitcoinjs-lib'],
  'sp-light-client-core': ['@bitcoindata/common', '@noble/hashes', 'bitcoinjs-lib', 'tiny-secp256k1'],
  'sp-light-client': ['@bitcoindata/common', 'bitcoin-headers', 'sp-light-client-core', 'capnp-es'],
  '@silent-payments/wallet': ['@bitcoindata/common', 'sp-light-client-core', 'bitcoinjs-lib'],
};
for (const directory of ['common', 'bitcoin-headers', 'sp-light-client-core', 'sp-light-client', 'wallet']) {
  const root = resolve(app, 'packages', directory);
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [...allowed[manifest.name]].sort());
  packages.set(manifest.name, { root, manifest });
}
const edges = new Map();
function exportedSource(pkg, subpath) {
  const entry = pkg.manifest.exports[subpath];
  assert.ok(entry, `Non-public import: ${pkg.manifest.name} ${subpath}`);
  const target = resolve(pkg.root, entry.import.replace('./dist/', './src/').replace(/\.js$/, '.ts'));
  assert.ok(existsSync(target), `Missing export: ${target}`);
  return target;
}
function check(directory, pkg) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      check(path, pkg);
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    const source = readFileSync(path, 'utf8');
    const sourceRoot = resolve(pkg.root, 'src');
    if (pkg.manifest.name !== '@silent-payments/wallet') {
      assert.ok(!/esplora/i.test(source), `Prototype provider leaked into scanning library: ${path}`);
    }
    assert.ok(
      !/new\s+Worker\b|\b(?:window|document|localStorage|indexedDB)\s*[.(]|\bfetch\s*\(/.test(source),
      `Implicit host capability: ${path}`,
    );
    if (relative(sourceRoot, path).startsWith('accounting/')) {
      assert.ok(!/\bDate\.now\s*\(|new\s+Date\s*\(\s*\)/.test(source), `Implicit accounting clock: ${path}`);
    }
    if (relative(sourceRoot, path).startsWith('spending/'))
      assert.ok(
        !/\bgetRandomValues\b|\b(?:localStorage|indexedDB)\b/.test(source),
        `Implicit send capability: ${path}`,
      );
    if (pkg.manifest.name === 'bitcoin-headers') {
      assert.ok(
        !/\b(?:async|await)\b|\bsetTimeout\s*\(/.test(source),
        `Header orchestration leaked into verifier: ${path}`,
      );
    }
    const children = [];
    edges.set(path, children);
    for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s*)['"]([^'"]+)['"]/gm)) {
      const specifier = match[1];
      if (specifier.startsWith('.')) {
        const target = resolve(dirname(path), specifier.replace(/\.js$/, '.ts'));
        assert.ok(!relative(sourceRoot, target).startsWith('..'), `Private package escape: ${path}`);
        assert.ok(existsSync(target), `Missing dependency: ${target}`);
        children.push(target);
      } else {
        const name = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/');
        assert.ok(allowed[pkg.manifest.name].includes(name), `Unexpected dependency ${specifier} in ${path}`);
        if (packages.has(name))
          children.push(
            exportedSource(packages.get(name), specifier === name ? '.' : `.${specifier.slice(name.length)}`),
          );
      }
    }
  }
}
for (const pkg of packages.values()) {
  for (const subpath of Object.keys(pkg.manifest.exports)) exportedSource(pkg, subpath);
  check(resolve(pkg.root, 'src'), pkg);
}
const visiting = new Set(),
  visited = new Set();
function acyclic(path) {
  assert.ok(!visiting.has(path), `Dependency cycle through ${path}`);
  if (visited.has(path)) return;
  visiting.add(path);
  for (const child of edges.get(path) ?? []) acyclic(child);
  visiting.delete(path);
  visited.add(path);
}
for (const path of edges.keys()) acyclic(path);
console.log('All five TypeScript package capability, dependency, export and cycle boundaries checked.');

// Check the actual worker entry points, not merely the new subpath in isolation.
function assertDecodeOnly(path, visited = new Set()) {
  if (visited.has(path)) return;
  visited.add(path);
  const source = readFileSync(path, 'utf8');
  // Type-only imports do not introduce runtime dependencies.
  const runtimeSource = source.replace(/^\s*(?:import|export) type\b[^;]*;/gm, '');
  for (const match of runtimeSource.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s*)['"]([^'"]+)['"]/gm)) {
    const specifier = match[1];
    const name = specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');
    assert.ok(
      !['bitcoinjs-lib', 'tiny-secp256k1'].includes(name),
      `Crypto dependency in decode worker: ${path} -> ${specifier}`,
    );
    if (specifier.startsWith('.')) {
      assertDecodeOnly(resolve(dirname(path), specifier.replace(/\.js$/, '.ts')), visited);
    } else if (packages.has(name)) {
      assertDecodeOnly(
        exportedSource(packages.get(name), specifier === name ? '.' : `.${specifier.slice(name.length)}`),
        visited,
      );
    } else {
      assert.ok(['capnp-es', '@noble/hashes'].includes(name), `Unexpected decode worker dependency: ${specifier}`);
    }
  }
}
for (const name of ['lightDecode.worker.ts', 'lightRangeDecode.worker.ts']) {
  assertDecodeOnly(resolve(app, 'src/providers', name));
}
console.log('Both decode worker dependency graphs exclude secp256k1 and bitcoinjs-lib.');
