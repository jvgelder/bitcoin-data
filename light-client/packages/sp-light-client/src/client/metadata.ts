import { NETWORKS, type ChainNetwork, type ChainTip, isHash32Hex } from '@bitcoindata/common';
import { type HealthResponse, type ManifestResponse } from '../types.js';
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('invalid API object');
  return v as Record<string, unknown>;
}
export function parseHealth(v: unknown): HealthResponse {
  const value = record(v);
  if (typeof value.ok !== 'boolean') throw new Error('invalid health response');
  return { ok: value.ok };
}
export function parseTip(v: unknown): ChainTip {
  const value = record(v);
  if (!integer(value.height) || !isHash32Hex(value.block_hash)) throw new Error('invalid chain tip');
  return { height: value.height, block_hash: value.block_hash };
}
export function parseManifest(v: unknown): ManifestResponse {
  const value = record(v);
  if (!NETWORKS.includes(value.network as ChainNetwork) || !integer(value.start_height) || !('tip' in value))
    throw new Error('unsupported or invalid current manifest');
  const tip = value.tip === null ? null : parseTip(value.tip);
  if (tip && tip.height < value.start_height) throw new Error('manifest tip precedes archive start');
  return { network: value.network as ChainNetwork, start_height: value.start_height, tip };
}
