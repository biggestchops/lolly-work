// SPDX-License-Identifier: MPL-2.0
import { deliveryFilename } from './s3.ts';
import {
  checkAllowedSocialFormats,
  composeSocialPostText,
  createSocialEgressFetch,
  extractDeliveryEditorial,
  getSocialProgress,
  readBoundedJson,
  resolveAltText,
  saveSocialProgress,
  validateHttpsServiceUrl,
  verifySocialDeliveryInput,
  type SocialNetworkOptions,
} from './social-common.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const MASTODON_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mp3'] as const;
const MASTODON_VISIBILITIES = ['public', 'unlisted', 'private'] as const;
export type MastodonVisibility = (typeof MASTODON_VISIBILITIES)[number];

export interface MastodonDeliveryOptions {
  instanceUrl: string;
  visibility?: MastodonVisibility;
  maxChars?: number;
  pollAttempts?: number;
  pollDelayMs?: number;
}

export function validateMastodonDelivery(options: MastodonDeliveryOptions, formats?: readonly string[]): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('mastodon delivery options must be an object');
  }
  validateHttpsServiceUrl(options.instanceUrl, 'mastodon delivery options.instanceUrl', { noQuery: true });
  if (options.visibility !== undefined && !MASTODON_VISIBILITIES.includes(options.visibility)) {
    throw new Error('mastodon delivery options.visibility must be "public", "unlisted", or "private"');
  }
  if (
    options.maxChars !== undefined
    && (typeof options.maxChars !== 'number' || !Number.isInteger(options.maxChars) || options.maxChars < 1 || options.maxChars > 10_000)
  ) {
    throw new Error('mastodon delivery options.maxChars must be an integer from 1 to 10000');
  }
  checkAllowedSocialFormats(formats, MASTODON_DELIVERY_FORMATS, 'mastodon');
}

function parseMastodonToken(secret: string | undefined): string {
  if (!secret?.trim()) throw new Error('mastodon delivery requires an OAuth access token');
  const trimmed = secret.trim();
  const token = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /[\r\n]/.test(token)) throw new Error('mastodon delivery token is invalid');
  return token;
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

export function createMastodonDeliveryProvider(
  options: MastodonDeliveryOptions,
  secret: string | undefined,
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): DeliveryProvider {
  validateMastodonDelivery(options);
  const token = parseMastodonToken(secret);
  const instanceBase = validateHttpsServiceUrl(
    options.instanceUrl,
    'mastodon delivery options.instanceUrl',
    { noQuery: true },
  ).toString().replace(/\/+$/, '');
  const socialFetch = createSocialEgressFetch(fetchImpl, network);
  const visibility: MastodonVisibility = options.visibility ?? 'public';
  const maxChars = options.maxChars ?? 500;
  const maxPollAttempts = Math.min(Math.max(options.pollAttempts ?? 5, 1), 15);
  const pollDelayMs = Math.min(Math.max(options.pollDelayMs ?? 150, 0), 5_000);

  return {
    kind: 'mastodon',

    async deliver(input: DeliveryInput) {
      verifySocialDeliveryInput(input, MASTODON_DELIVERY_FORMATS, 'mastodon');

      const prior = getSocialProgress(input);
      let mediaId = prior?.mediaId;
      let statusId = prior?.statusId;
      let statusUrl = prior?.url;

      if (statusId) {
        return {
          remoteId: statusId,
          ...(statusUrl ? { url: statusUrl } : {}),
          transformation: 'provider-managed',
        };
      }

      const editorial = extractDeliveryEditorial(input);
      const altText = resolveAltText(editorial, input.name);

      if (!mediaId) {
        const filename = deliveryFilename(input.name, input.format);
        const form = new FormData();
        const fileCopy = new Uint8Array(input.bytes.byteLength);
        fileCopy.set(input.bytes);
        form.append('file', new Blob([fileCopy], { type: input.contentType }), filename);
        form.append('description', altText);

        await input.authorize?.();
        const uploadRes = await socialFetch(`${instanceBase}/api/v2/media`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
          body: form,
        });
        if (uploadRes.status !== 200 && uploadRes.status !== 202) {
          await uploadRes.body?.cancel().catch(() => {});
          throw new Error(`mastodon media upload failed (${uploadRes.status})`);
        }
        const mediaData = await readBoundedJson<{ id?: unknown }>(uploadRes, 'mastodon media upload');
        const createdMediaId = typeof mediaData.id === 'string' && mediaData.id.trim()
          ? mediaData.id.trim()
          : typeof mediaData.id === 'number'
            ? String(mediaData.id)
            : '';
        if (!createdMediaId || !/^[A-Za-z0-9_-]{1,128}$/.test(createdMediaId)) {
          throw new Error('mastodon media upload returned no valid media id');
        }
        mediaId = createdMediaId;
        await saveSocialProgress(input, { phase: 'media-uploaded', mediaId });

        if (uploadRes.status === 202) {
          let ready = false;
          for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
            await sleep(pollDelayMs);
            const pollRes = await socialFetch(`${instanceBase}/api/v1/media/${encodeURIComponent(mediaId)}`, {
              method: 'GET',
              headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/json',
              },
            });
            if (pollRes.status === 206) {
              await pollRes.body?.cancel().catch(() => {});
              continue;
            }
            if (pollRes.status === 200) {
              const polled = await readBoundedJson<{ url?: unknown }>(pollRes, 'mastodon media poll');
              if (polled.url !== null) {
                ready = true;
                break;
              }
              continue;
            }
            await pollRes.body?.cancel().catch(() => {});
            throw new Error(`mastodon media poll failed (${pollRes.status})`);
          }
          if (!ready) {
            throw new Error('mastodon media attachment is still processing; retry delivery shortly');
          }
        }
      }

      const statusText = composeSocialPostText(editorial, input.name, maxChars);
      await input.authorize?.();
      const postRes = await socialFetch(`${instanceBase}/api/v1/statuses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': input.deliveryId,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          status: statusText,
          media_ids: [mediaId],
          visibility,
        }),
      });
      if (!postRes.ok) {
        await postRes.body?.cancel().catch(() => {});
        throw new Error(`mastodon status publish failed (${postRes.status})`);
      }
      const postData = await readBoundedJson<{ id?: unknown; url?: unknown; uri?: unknown }>(postRes, 'mastodon status publish');
      const createdStatusId = typeof postData.id === 'string' && postData.id.trim()
        ? postData.id.trim()
        : typeof postData.id === 'number'
          ? String(postData.id)
          : '';
      if (!createdStatusId) {
        throw new Error('mastodon status publish returned no status id');
      }
      statusId = createdStatusId;

      const urlCandidate = typeof postData.url === 'string' && postData.url.trim()
        ? postData.url.trim()
        : typeof postData.uri === 'string' && postData.uri.trim()
          ? postData.uri.trim()
          : undefined;
      if (urlCandidate) {
        try {
          statusUrl = validateHttpsServiceUrl(urlCandidate, 'mastodon status url').toString();
        } catch {
          statusUrl = undefined;
        }
      }

      await saveSocialProgress(input, {
        phase: 'completed',
        remoteId: statusId,
        mediaId,
        statusId,
        ...(statusUrl ? { url: statusUrl } : {}),
      });

      return {
        remoteId: statusId,
        ...(statusUrl ? { url: statusUrl } : {}),
        transformation: 'provider-managed',
      };
    },
  };
}
