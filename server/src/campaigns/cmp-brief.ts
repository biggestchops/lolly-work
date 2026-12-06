// SPDX-License-Identifier: MPL-2.0
import { getAccessToken, parseOAuthCredential } from '../catalog/providers/oauth.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { CmpBriefSnapshot } from './types.ts';

export interface CmpBriefReaderOptions {
  providerId?: string;
  baseUrl?: string;
  tokenUrl?: string;
  secret: string | undefined;
  campaignId?: string;
  taskId?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const DEFAULT_CMP_BASE = 'https://api.cmp.optimizely.com';
const SAFE_CMP_ID = /^[A-Za-z0-9_.-]{1,200}$/;

function normalizeIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function normalizeFieldKey(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}

function unwrapData(doc: unknown): Record<string, unknown> {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
  const obj = doc as Record<string, unknown>;
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    return obj.data as Record<string, unknown>;
  }
  return obj;
}

function extractBriefFields(raw: unknown): Record<string, unknown> {
  const root = unwrapData(raw);
  const out: Record<string, unknown> = {};
  const candidate = root.fields ?? root.components ?? root.brief_fields;
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const rawKey = typeof entry.key === 'string' && entry.key.trim()
        ? entry.key
        : typeof entry.api_name === 'string' && entry.api_name.trim()
          ? entry.api_name
          : typeof entry.id === 'string' && entry.id.trim()
            ? entry.id
            : typeof entry.name === 'string' && entry.name.trim()
              ? entry.name
              : typeof entry.label === 'string' && entry.label.trim()
                ? entry.label
                : '';
      const key = normalizeFieldKey(rawKey);
      if (!key) continue;
      const val = entry.value !== undefined ? entry.value : entry.values;
      if (val !== undefined) out[key] = val;
    }
    return out;
  }
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    for (const [k, v] of Object.entries(candidate as Record<string, unknown>)) {
      const key = normalizeFieldKey(k);
      if (key && v !== undefined) out[key] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(root)) {
    if (['id', 'task_id', 'campaign_id', 'created_at', 'updated_at', 'links'].includes(k)) continue;
    const key = normalizeFieldKey(k);
    if (key && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || Array.isArray(v))) {
      out[key] = v;
    }
  }
  return out;
}

async function resolveCmpAuthToken(
  providerKey: string,
  secret: string | undefined,
  tokenUrl: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (!secret?.trim()) throw new Error('optimizely-cmp brief reader requires a credential');
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    return getAccessToken({
      providerId: providerKey,
      cred: parseOAuthCredential(trimmed),
      tokenUrl,
      fetchImpl,
    });
  }
  const token = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /[\r\n]/.test(token)) throw new Error('optimizely-cmp brief credential is invalid');
  return token;
}

export async function readCmpBrief(opts: CmpBriefReaderOptions): Promise<CmpBriefSnapshot> {
  if (!opts.campaignId && !opts.taskId) {
    throw new Error('optimizely-cmp brief requires campaignId or taskId');
  }
  if (opts.campaignId !== undefined && !SAFE_CMP_ID.test(opts.campaignId)) {
    throw new Error('invalid optimizely-cmp campaignId');
  }
  if (opts.taskId !== undefined && !SAFE_CMP_ID.test(opts.taskId)) {
    throw new Error('invalid optimizely-cmp taskId');
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = (opts.baseUrl ?? DEFAULT_CMP_BASE).replace(/\/+$/, '');
  let parsedBase: URL;
  try { parsedBase = new URL(base); } catch { throw new Error('optimizely-cmp baseUrl is invalid'); }
  if (parsedBase.protocol !== 'https:' || parsedBase.username || parsedBase.password) {
    throw new Error('optimizely-cmp baseUrl must be an HTTPS URL without credentials');
  }
  const tokenUrl = opts.tokenUrl ?? `${parsedBase.origin}/o/oauth2/v1/token`;
  const token = await resolveCmpAuthToken(opts.providerId ?? 'cmp-brief', opts.secret, tokenUrl, fetchImpl);

  const getJson = async (path: string): Promise<Record<string, unknown>> => {
    const res = await fetchImpl(`${base}${path}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`optimizely-cmp brief GET ${path} failed (${res.status})`);
    }
    return unwrapData(await res.json());
  };

  const campaignDoc = opts.campaignId
    ? await getJson(`/v3/campaigns/${encodeURIComponent(opts.campaignId)}`)
    : null;
  const taskDoc = opts.taskId
    ? await getJson(`/v3/tasks/${encodeURIComponent(opts.taskId)}`)
    : null;
  const briefDoc = opts.taskId
    ? await getJson(`/v3/tasks/${encodeURIComponent(opts.taskId)}/brief`)
    : null;

  const fields: Record<string, unknown> = {
    ...(campaignDoc ? extractBriefFields(campaignDoc) : {}),
    ...(briefDoc ? extractBriefFields(briefDoc) : {}),
  };

  const title = (typeof taskDoc?.title === 'string' && taskDoc.title.trim())
    ? taskDoc.title.trim()
    : (typeof campaignDoc?.title === 'string' && campaignDoc.title.trim())
      ? campaignDoc.title.trim()
      : (typeof campaignDoc?.name === 'string' && campaignDoc.name.trim())
        ? campaignDoc.name.trim()
        : undefined;

  const description = (typeof taskDoc?.description === 'string' && taskDoc.description.trim())
    ? taskDoc.description.trim()
    : (typeof campaignDoc?.description === 'string' && campaignDoc.description.trim())
      ? campaignDoc.description.trim()
      : undefined;

  const publishAt = normalizeIsoDate(taskDoc?.start_date ?? campaignDoc?.start_date);
  const targetAt = normalizeIsoDate(taskDoc?.due_date ?? campaignDoc?.due_date ?? campaignDoc?.end_date);
  const fetchedAt = (opts.now ?? (() => new Date()))().toISOString();

  const sha256 = sha256Hex(canonicalJson({
    campaignId: opts.campaignId ?? null,
    taskId: opts.taskId ?? null,
    title: title ?? null,
    description: description ?? null,
    fields,
    targetAt: targetAt ?? null,
    publishAt: publishAt ?? null,
  }));

  return {
    ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    fields,
    ...(targetAt ? { targetAt } : {}),
    ...(publishAt ? { publishAt } : {}),
    sha256,
    fetchedAt,
  };
}
