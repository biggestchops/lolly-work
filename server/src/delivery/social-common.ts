// SPDX-License-Identifier: MPL-2.0
import { isIP } from 'node:net';
import { readBlobBody } from '../blobs/types.ts';
import {
  createProviderFetch,
  ProviderEgressError,
  providerDestination,
  type ProviderNetworkPolicy,
  type ProviderResolver,
} from '../catalog/providers/egress.ts';
import { checkedDamInput } from './dam-write.ts';
import type { DeliveryInput, DeliveryProgress } from './types.ts';

export const MAX_SOCIAL_RESPONSE_BYTES = 64 * 1024;

export interface SocialNetworkOptions {
  policy?: ProviderNetworkPolicy;
  resolver?: ProviderResolver;
}

export interface SocialEditorial {
  title?: string;
  postCopy?: string;
  altText?: string;
  ctaLabel?: string;
  utmUrl?: string;
  hashtags?: string[];
  firstComment?: string;
  channel?: string;
}

const DEFAULT_SOCIAL_EGRESS_POLICY: ProviderNetworkPolicy = Object.freeze({
  allowedPrivateOrigins: [],
  redirectOrigins: [],
  maxBytes: 128 * 1024 * 1024,
});

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(text)].map((seg) => seg.segment);
  }
  return Array.from(text);
}

export function countGraphemes(text: string): number {
  return splitGraphemes(text).length;
}

export function truncateGraphemes(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const units = splitGraphemes(text);
  if (units.length <= maxChars) return text;
  if (maxChars === 1) return units[0] ?? '';
  return `${units.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

export function normalizeHashtags(hashtags: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(hashtags) || !hashtags.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of hashtags) {
    if (typeof raw !== 'string') continue;
    for (const token of raw.split(/[\s,]+/)) {
      const bare = token.trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}_-]/gu, '');
      if (!bare) continue;
      const key = bare.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(`#${bare}`);
    }
  }
  return out;
}

function copyMentionsTag(copy: string, tag: string): boolean {
  if (!copy) return false;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s([{"'])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu').test(copy);
}

export function extractDeliveryEditorial(input: DeliveryInput): SocialEditorial | undefined {
  const rawPacket = input.packet as { json?: Record<string, unknown>; editorial?: unknown } | undefined;
  const candidate = rawPacket?.json?.editorial ?? rawPacket?.editorial;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const obj = candidate as Record<string, unknown>;
  const str = (key: string) => (typeof obj[key] === 'string' && obj[key].trim() ? obj[key].trim() : undefined);
  const hashtags = Array.isArray(obj.hashtags)
    ? obj.hashtags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    ...(str('title') ? { title: str('title') } : {}),
    ...(str('postCopy') ? { postCopy: str('postCopy') } : {}),
    ...(str('altText') ? { altText: str('altText') } : {}),
    ...(str('ctaLabel') ? { ctaLabel: str('ctaLabel') } : {}),
    ...(str('utmUrl') ? { utmUrl: str('utmUrl') } : {}),
    ...(hashtags?.length ? { hashtags } : {}),
    ...(str('firstComment') ? { firstComment: str('firstComment') } : {}),
    ...(str('channel') ? { channel: str('channel') } : {}),
  };
}

export function resolveAltText(editorial: SocialEditorial | undefined, fallbackName: string): string {
  return editorial?.altText?.trim() || editorial?.title?.trim() || fallbackName;
}

export function composeSocialPostText(
  editorial: SocialEditorial | undefined,
  fallbackName: string,
  maxChars: number,
): string {
  const fallback = editorial?.title?.trim() || fallbackName;
  if (!editorial) return truncateGraphemes(fallback, maxChars);

  const copy = (editorial.postCopy ?? '').trim();
  const utmUrl = (editorial.utmUrl ?? '').trim();
  const ctaLabel = (editorial.ctaLabel ?? '').trim();
  const urlLine = utmUrl && !copy.includes(utmUrl)
    ? (ctaLabel && !copy.includes(ctaLabel) ? `${ctaLabel}: ${utmUrl}` : utmUrl)
    : '';
  const tags = normalizeHashtags(editorial.hashtags).filter((tag) => !copyMentionsTag(copy, tag));

  if (!copy && !urlLine && tags.length === 0) {
    return truncateGraphemes(fallback, maxChars);
  }

  let keptTags = [...tags];
  const assemble = (body: string, tagList: readonly string[]): string => {
    const tail = [urlLine, tagList.join(' ')].filter(Boolean).join('\n');
    if (body && tail) return `${body}\n\n${tail}`;
    return body || tail;
  };

  const initial = assemble(copy, keptTags);
  if (countGraphemes(initial) <= maxChars) return initial;

  while (keptTags.length > 0 && countGraphemes(assemble(copy, keptTags)) > maxChars) {
    const withoutCopy = assemble('', keptTags);
    if (!copy && countGraphemes(withoutCopy) <= maxChars) return withoutCopy;
    if (copy && countGraphemes(withoutCopy) + 6 <= maxChars) break;
    keptTags = keptTags.slice(0, -1);
  }

  const tail = [urlLine, keptTags.join(' ')].filter(Boolean).join('\n');
  if (copy && tail) {
    const budgetForCopy = maxChars - countGraphemes(tail) - 2;
    if (budgetForCopy >= 4) {
      return `${truncateGraphemes(copy, budgetForCopy)}\n\n${tail}`;
    }
  }
  return truncateGraphemes(assemble(copy, keptTags), maxChars);
}

export function validateHttpsServiceUrl(raw: unknown, label: string, opts?: { noQuery?: boolean }): URL {
  if (typeof raw !== 'string' || !raw.trim() || /[\s\\\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error(`${label} must be an HTTPS URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label} must be an HTTPS URL`);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || parsed.hash
    || parsed.port === '0'
    || /[*%]/.test(parsed.hostname)
  ) {
    throw new Error(`${label} must be an HTTPS URL without credentials or a fragment`);
  }
  if (opts?.noQuery && parsed.search) {
    throw new Error(`${label} must not include query parameters`);
  }
  return parsed;
}

export function checkAllowedSocialFormats(
  formats: readonly string[] | undefined,
  allowed: readonly string[],
  kindLabel: string,
): void {
  if (!formats) return;
  for (const fmt of formats) {
    if (!allowed.includes(fmt.toLowerCase())) {
      throw new Error(`${kindLabel} delivery format "${fmt}" is not supported (allowed: ${allowed.join(', ')})`);
    }
  }
}

export function verifySocialDeliveryInput(
  input: DeliveryInput,
  allowedFormats: readonly string[],
  kindLabel: string,
  maxBytes?: number,
): void {
  checkedDamInput(input);
  const fmt = input.format.toLowerCase();
  if (!allowedFormats.includes(fmt)) {
    throw new Error(`${kindLabel} delivery does not support format "${fmt}"`);
  }
  if (maxBytes !== undefined && input.bytes.byteLength > maxBytes) {
    throw new Error(`${kindLabel} delivery payload (${input.bytes.byteLength} bytes) exceeds ${maxBytes} byte ceiling`);
  }
}

function isLocalhostName(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  return lower === 'localhost' || lower.endsWith('.localhost');
}

export function createSocialEgressFetch(
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): typeof fetch {
  const policy: ProviderNetworkPolicy = network?.policy ?? DEFAULT_SOCIAL_EGRESS_POLICY;
  const useProviderFetch = !fetchImpl || fetchImpl === globalThis.fetch || Boolean(network?.policy || network?.resolver);
  const baseFetch = useProviderFetch
    ? createProviderFetch(policy, fetchImpl === globalThis.fetch ? undefined : fetchImpl, network?.resolver)
    : fetchImpl!;

  return async (input, init) => {
    const rawUrl = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
    const parsed = validateHttpsServiceUrl(rawUrl, 'social delivery target URL');
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!policy.allowedPrivateOrigins.includes(parsed.origin)) {
      if (isLocalhostName(bareHost)) {
        throw new ProviderEgressError('address');
      }
      if (isIP(bareHost)) {
        await providerDestination(parsed.toString(), policy);
      }
    }
    const res = await baseFetch(parsed.toString(), {
      ...init,
      redirect: 'error',
      signal: init?.signal ?? AbortSignal.timeout(30_000),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderEgressError('redirect');
    }
    return res;
  };
}

export async function readBoundedResponseText(
  res: Response,
  label: string,
  maxBytes = MAX_SOCIAL_RESPONSE_BYTES,
): Promise<string> {
  const declaredLen = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${label} response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  let buf: Buffer;
  try {
    buf = await readBlobBody(res.body, maxBytes);
  } catch {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${label} response exceeds ${maxBytes} bytes`);
  }
  return buf.toString('utf8');
}

export async function readBoundedJson<T = Record<string, unknown>>(
  res: Response,
  label: string,
  maxBytes = MAX_SOCIAL_RESPONSE_BYTES,
): Promise<T> {
  const text = await readBoundedResponseText(res, label, maxBytes);
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

export function getSocialProgress(input: DeliveryInput): DeliveryProgress | undefined {
  return input.progress ?? input.providerProgress;
}

export async function saveSocialProgress(
  input: DeliveryInput,
  patch: Partial<DeliveryProgress>,
): Promise<DeliveryProgress> {
  const current = getSocialProgress(input);
  const next: DeliveryProgress = { ...(current ?? {}), ...patch };
  input.progress = next;
  input.providerProgress = next;
  if (input.checkpoint) await input.checkpoint(next);
  if (input.onProgress && input.onProgress !== input.checkpoint) {
    await input.onProgress(next);
  }
  return next;
}
