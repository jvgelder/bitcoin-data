import type { ApiAuthOptions } from '../types.js';

export function requestHeaders(accept: string, auth?: ApiAuthOptions): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  if (!auth?.apiKey) return headers;
  if (auth.apiKeyPlacement === 'header') headers[auth.apiKeyName || 'x-api-key'] = auth.apiKey;
  if (auth.apiKeyPlacement === 'bearer') headers.Authorization = `Bearer ${auth.apiKey}`;
  return headers;
}

export function requestUrl(baseUrl: string, path: string, auth?: ApiAuthOptions, search?: URLSearchParams): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const query = new URLSearchParams(search);
  if (auth?.apiKey && auth.apiKeyPlacement === 'query') query.set(auth.apiKeyName || 'api_key', auth.apiKey);
  const suffix = query.toString();
  return `${baseUrl}${normalizedPath}${suffix ? `?${suffix}` : ''}`;
}

export function ensureOk(response: Response, message: string): void {
  if (response.ok) return;
  void response.body?.cancel().catch(() => {});
  throw new Error(message);
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) throw new Error('a base URL is required');
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}
