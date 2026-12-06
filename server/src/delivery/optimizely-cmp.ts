// SPDX-License-Identifier: MPL-2.0
import { getAccessToken, parseOAuthCredential } from '../catalog/providers/oauth.ts';
import { checkedDamInput, exactOrigins, storageUrl } from './dam-write.ts';
import { deliveryFilename } from './s3.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export interface OptimizelyCmpDeliveryOptions {
  baseUrl?: string;
  tokenUrl?: string;
  uploadOrigins?: string[];
  folderId?: string;
  taskId?: string;
  labels?: string[];
}

const DEFAULT_BASE_URL = 'https://api.cmp.optimizely.com';
const CMP_UPLOAD_HOSTS = /(^|\.)(cmp\.optimizely\.com|optimizely\.com|welcomesoftware\.com|welcomecdn\.com)$/i;
const SAFE_ID = /^[A-Za-z0-9_.-]{1,200}$/;

export function validateOptimizelyCmpDelivery(options: OptimizelyCmpDeliveryOptions): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('optimizely-cmp delivery options must be an object');
  }
  for (const key of ['baseUrl', 'tokenUrl'] as const) {
    const raw = options[key];
    if (raw === undefined) continue;
    let parsed: URL | null = null;
    try { parsed = new URL(String(raw)); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new Error(`optimizely-cmp delivery options.${key} must be an HTTPS URL without credentials or a fragment`);
    }
  }
  if (options.uploadOrigins !== undefined) {
    exactOrigins(options.uploadOrigins, 'optimizely-cmp uploadOrigins');
  }
  if (options.folderId !== undefined && (typeof options.folderId !== 'string' || !SAFE_ID.test(options.folderId))) {
    throw new Error('optimizely-cmp delivery options.folderId is invalid');
  }
  if (options.taskId !== undefined && (typeof options.taskId !== 'string' || !SAFE_ID.test(options.taskId))) {
    throw new Error('optimizely-cmp delivery options.taskId is invalid');
  }
  if (options.labels !== undefined && (!Array.isArray(options.labels) || options.labels.some((l) => typeof l !== 'string' || !l.trim() || l.length > 100))) {
    throw new Error('optimizely-cmp delivery options.labels must be non-empty strings');
  }
}

function checkUploadTarget(rawUrl: unknown, configuredOrigins: string[] | null, apiOrigin: string): string {
  if (configuredOrigins) return storageUrl(rawUrl, configuredOrigins);
  if (typeof rawUrl !== 'string' || /[\s\\]/.test(rawUrl)) {
    throw new Error('optimizely-cmp upload URL is invalid');
  }
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new Error('optimizely-cmp upload URL is invalid'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new Error('optimizely-cmp upload URL must be HTTPS without credentials or fragment');
  }
  if (parsed.origin !== apiOrigin && !CMP_UPLOAD_HOSTS.test(parsed.hostname)) {
    throw new Error('optimizely-cmp upload URL is outside allowed origins');
  }
  return parsed.toString();
}

async function resolveCmpToken(
  secret: string | undefined,
  tokenUrl: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (!secret?.trim()) throw new Error('optimizely-cmp delivery has no credential');
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    return getAccessToken({
      providerId: 'delivery:optimizely-cmp',
      cred: parseOAuthCredential(trimmed),
      tokenUrl,
      fetchImpl,
    });
  }
  const token = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /[\r\n]/.test(token)) throw new Error('optimizely-cmp delivery token is invalid');
  return token;
}

interface CmpUploadTicket {
  upload_url?: unknown;
  id?: unknown;
  key?: unknown;
}

function extractAssetMeta(raw: unknown): { id: string; url?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('optimizely-cmp asset response is not an object');
  }
  const top = raw as Record<string, unknown>;
  const inner = top.data && typeof top.data === 'object' && !Array.isArray(top.data)
    ? (top.data as Record<string, unknown>)
    : top;
  const id = typeof inner.id === 'string' && SAFE_ID.test(inner.id) ? inner.id : '';
  if (!id) throw new Error('optimizely-cmp asset creation returned no valid id');
  const urlCandidate = typeof inner.public_url === 'string'
    ? inner.public_url
    : typeof inner.url === 'string' ? inner.url : undefined;
  let url: string | undefined;
  if (urlCandidate) {
    try {
      const parsed = new URL(urlCandidate);
      if (parsed.protocol === 'https:') url = parsed.toString();
    } catch { /* ignore invalid optional URL */ }
  }
  return { id, ...(url ? { url } : {}) };
}

export function createOptimizelyCmpDeliveryProvider(
  options: OptimizelyCmpDeliveryOptions,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): DeliveryProvider {
  validateOptimizelyCmpDelivery(options);
  const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const apiOrigin = new URL(base).origin;
  const tokenUrl = options.tokenUrl ?? `${apiOrigin}/o/oauth2/v1/token`;
  const configuredOrigins = options.uploadOrigins
    ? exactOrigins(options.uploadOrigins, 'optimizely-cmp uploadOrigins')
    : null;

  const apiGet = async <T>(path: string): Promise<T> => {
    const token = await resolveCmpToken(secret, tokenUrl, fetchImpl);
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
      throw new Error(`optimizely-cmp GET ${path} failed (${res.status})`);
    }
    return (await res.json()) as T;
  };

  const apiPost = async <T>(path: string, payload: Record<string, unknown>): Promise<T> => {
    const token = await resolveCmpToken(secret, tokenUrl, fetchImpl);
    const res = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`optimizely-cmp POST ${path} failed (${res.status})`);
    }
    const text = await res.text();
    return (text.trim() ? JSON.parse(text) : {}) as T;
  };

  const putStagedBytes = async (uploadUrl: string, bytes: Uint8Array, contentType: string): Promise<void> => {
    const put = await fetchImpl(uploadUrl, {
      method: 'PUT',
      redirect: 'error',
      headers: {
        'content-type': contentType,
        'content-length': String(bytes.byteLength),
      },
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      signal: AbortSignal.timeout(30_000),
    });
    if (!put.ok) {
      await put.body?.cancel().catch(() => {});
      throw new Error(`optimizely-cmp staged PUT failed (${put.status})`);
    }
    await put.body?.cancel().catch(() => {});
  };

  return {
    kind: 'optimizely-cmp',

    async deliver(input: DeliveryInput) {
      checkedDamInput(input);
      if (input.progress && (input.progress.phase === 'creating' || input.progress.phase === 'packet-creating')) {
        throw new Error('Optimizely CMP asset creation outcome is uncertain; reconcile with the operator before retrying.');
      }

      let remoteId = input.progress?.remoteId;
      let assetUrl: string | undefined;
      let taskAttached = input.progress?.taskAttached === true;
      let packetAssetId = input.progress?.packetAssetId;
      let packetTaskAttached = input.progress?.packetTaskAttached === true;

      const fileName = deliveryFilename(input.name, input.format);

      if (!remoteId) {
        const ticket = await apiGet<CmpUploadTicket>('/v3/upload-url');
        const uploadUrl = checkUploadTarget(ticket.upload_url, configuredOrigins, apiOrigin);
        await input.authorize?.();
        await putStagedBytes(uploadUrl, input.bytes, input.contentType);
        await input.checkpoint?.({ phase: 'creating' });
        await input.authorize?.();
        const created = extractAssetMeta(await apiPost('/v3/assets', {
          title: input.name,
          file_name: fileName,
          ...(typeof ticket.id === 'string' && ticket.id ? { upload_id: ticket.id } : { upload_url: uploadUrl }),
          ...(typeof ticket.key === 'string' && ticket.key ? { key: ticket.key } : {}),
          ...(options.folderId ? { folder_id: options.folderId } : {}),
          ...(options.labels?.length ? { labels: options.labels } : {}),
        }));
        remoteId = created.id;
        assetUrl = created.url;
        await input.checkpoint?.({ phase: 'created', remoteId });
      }

      if (options.taskId && !taskAttached) {
        await input.authorize?.();
        await apiPost(`/v3/tasks/${encodeURIComponent(options.taskId)}/assets`, {
          asset_id: remoteId,
          id: remoteId,
        });
        taskAttached = true;
        await input.checkpoint?.({ phase: 'attached', remoteId, taskAttached: true });
      }

      if (input.packet) {
        if (!packetAssetId) {
          const packetTicket = await apiGet<CmpUploadTicket>('/v3/upload-url');
          const packetUploadUrl = checkUploadTarget(packetTicket.upload_url, configuredOrigins, apiOrigin);
          await input.authorize?.();
          await putStagedBytes(packetUploadUrl, input.packet.bytes, 'application/json');
          await input.checkpoint?.({
            phase: 'packet-creating',
            remoteId,
            ...(taskAttached ? { taskAttached: true } : {}),
          });
          const packetCreated = extractAssetMeta(await apiPost('/v3/assets', {
            title: `${input.name} release packet`,
            file_name: `${fileName}.packet.json`,
            ...(typeof packetTicket.id === 'string' && packetTicket.id ? { upload_id: packetTicket.id } : { upload_url: packetUploadUrl }),
            ...(typeof packetTicket.key === 'string' && packetTicket.key ? { key: packetTicket.key } : {}),
            ...(options.folderId ? { folder_id: options.folderId } : {}),
          }));
          packetAssetId = packetCreated.id;
          await input.checkpoint?.({
            phase: 'packet-created',
            remoteId,
            ...(taskAttached ? { taskAttached: true } : {}),
            packetAssetId,
          });
        }
        if (options.taskId && !packetTaskAttached) {
          await input.authorize?.();
          await apiPost(`/v3/tasks/${encodeURIComponent(options.taskId)}/assets`, {
            asset_id: packetAssetId,
            id: packetAssetId,
          });
          packetTaskAttached = true;
          await input.checkpoint?.({
            phase: 'completed',
            remoteId,
            taskAttached: true,
            packetAssetId,
            packetTaskAttached: true,
          });
        }
      }

      return {
        remoteId,
        ...(assetUrl ? { url: assetUrl } : {}),
        deliveredSha256: input.sha256,
        transformation: 'none',
      };
    },
  };
}
