import { defineConfig, mergeConfig, type UserConfig } from 'vite';
import base from './vite.config';
const config: UserConfig = mergeConfig(
  base,
  defineConfig({
    server: {
      port: 5187,
      proxy: {},
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    },
    build: { outDir: 'dist-bench', rollupOptions: { input: 'bench.html' } },
  }),
);

if (config.server) config.server.proxy = {};
export default config;
