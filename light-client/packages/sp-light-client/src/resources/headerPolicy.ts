import type { HeaderPolicy } from 'bitcoin-headers';
import { CLIENT_REORG_DEPTH, MAX_HEADER_HEIGHT } from './limits.js';

export const CLIENT_HEADER_POLICY: HeaderPolicy = Object.freeze({
  maxHeight: MAX_HEADER_HEIGHT,
  reorgDepth: CLIENT_REORG_DEPTH,
});
