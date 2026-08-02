import { readFile, access } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
// Node 24+, source-only measurements independent of the frontend native bundler.
export async function resolve(specifier, context, next) {
  if (
    (specifier.startsWith('.') || specifier.startsWith('/')) &&
    context.parentURL &&
    !/\.(?:ts|tsx|js|mjs|json|wasm)$/i.test(specifier)
  ) {
    for (const suffix of ['.ts', '.js', '/index.ts']) {
      const url = new URL(specifier + suffix, context.parentURL);
      try {
        await access(url);
        return { url: url.href, shortCircuit: true };
      } catch {
        /* empty */
      }
    }
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url.endsWith('.ts'))
    return {
      format: 'module',
      source: stripTypeScriptTypes((await readFile(new URL(url), 'utf8')).replace(/\bimport\.meta\.env\b/g, '({})'), {
        mode: 'transform',
        sourceUrl: url,
      }),
      shortCircuit: true,
    };
  return next(url, context);
}
