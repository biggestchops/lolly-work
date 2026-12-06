// SPDX-License-Identifier: MPL-2.0
import { getAccessToken, parseOAuthCredential } from '../catalog/providers/oauth.ts';
import {
  checkAllowedSocialFormats,
  composeSocialPostText,
  createSocialEgressFetch,
  extractDeliveryEditorial,
  getSocialProgress,
  readBoundedJson,
  readBoundedResponseText,
  resolveAltText,
  saveSocialProgress,
  validateHttpsServiceUrl,
  verifySocialDeliveryInput,
  type SocialNetworkOptions,
} from './social-common.ts';
import type { DeliveryInput, DeliveryProvider } from './types.ts';

export const LINKEDIN_DELIVERY_FORMATS = ['png', 'jpg', 'jpeg', 'gif', 'pdf'] as const;
const LINKEDIN_VISIBILITIES = ['PUBLIC', 'CONNECTIONS'] as const;
export type LinkedinVisibility = (typeof LINKEDIN_VISIBILITIES)[number];

const DEFAULT_LINKEDIN_API_BASE = 'https://api.linkedin.com';
const DEFAULT_LINKEDIN_TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
const AUTHOR_URN_RE = /^urn:li:(?:organization|person):[A-Za-z0-9_-]{1,128}$/;
const ASSET_URN_RE = /^urn:li:(?:image|document|digitalmediaAsset):[A-Za-z0-9_:-]{1,200}$/;
const POST_URN_RE = /^urn:li:(?:share|ugcPost|post):[A-Za-z0-9_:-]{1,200}$/;
const LINKEDIN_API_VERSION = '202504';
const LINKEDIN_MAX_COMMENTARY = 3000;

export interface LinkedinDeliveryOptions {
  authorUrn: string;
  visibility?: LinkedinVisibility;
  apiBaseUrl?: string;
  tokenUrl?: string;
}

export function validateLinkedinDelivery(options: LinkedinDeliveryOptions, formats?: readonly string[]): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('linkedin delivery options must be an object');
  }
  if (typeof options.authorUrn !== 'string' || !AUTHOR_URN_RE.test(options.authorUrn.trim())) {
    throw new Error('linkedin delivery options.authorUrn must be "urn:li:organization:..." or "urn:li:person:..."');
  }
  if (options.visibility !== undefined && !LINKEDIN_VISIBILITIES.includes(options.visibility)) {
    throw new Error('linkedin delivery options.visibility must be "PUBLIC" or "CONNECTIONS"');
  }
  if (options.apiBaseUrl !== undefined) {
    validateHttpsServiceUrl(options.apiBaseUrl, 'linkedin delivery options.apiBaseUrl', { noQuery: true });
  }
  if (options.tokenUrl !== undefined) {
    validateHttpsServiceUrl(options.tokenUrl, 'linkedin delivery options.tokenUrl', { noQuery: true });
  }
  checkAllowedSocialFormats(formats, LINKEDIN_DELIVERY_FORMATS, 'linkedin');
}

async function resolveLinkedinToken(
  secret: string | undefined,
  authorUrn: string,
  tokenUrl: string,
  socialFetch: typeof fetch,
): Promise<string> {
  if (!secret?.trim()) throw new Error('linkedin delivery requires a bearer token or OAuth refresh credential');
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    return getAccessToken({
      providerId: `delivery:linkedin:${authorUrn}`,
      cred: parseOAuthCredential(trimmed),
      tokenUrl,
      fetchImpl: socialFetch,
    });
  }
  const token = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!token || /[\r\n]/.test(token)) throw new Error('linkedin delivery token is invalid');
  return token;
}

export function linkedinPostFeedUrl(postUrn: string): string {
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}/`;
}

export function createLinkedinDeliveryProvider(
  options: LinkedinDeliveryOptions,
  secret: string | undefined,
  fetchImpl?: typeof fetch,
  network?: SocialNetworkOptions,
): DeliveryProvider {
  validateLinkedinDelivery(options);
  if (!secret?.trim()) throw new Error('linkedin delivery requires a bearer token or OAuth refresh credential');
  const trimmedSecret = secret.trim();
  if (trimmedSecret.startsWith('{')) {
    parseOAuthCredential(trimmedSecret);
  }
  const authorUrn = options.authorUrn.trim();
  const visibility: LinkedinVisibility = options.visibility ?? 'PUBLIC';
  const apiBase = validateHttpsServiceUrl(
    options.apiBaseUrl ?? DEFAULT_LINKEDIN_API_BASE,
    'linkedin delivery options.apiBaseUrl',
    { noQuery: true },
  ).toString().replace(/\/+$/, '');
  const tokenUrl = validateHttpsServiceUrl(
    options.tokenUrl ?? DEFAULT_LINKEDIN_TOKEN_URL,
    'linkedin delivery options.tokenUrl',
    { noQuery: true },
  ).toString();
  const socialFetch = createSocialEgressFetch(fetchImpl, network);

  const restHeaders = (token: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    'linkedin-version': LINKEDIN_API_VERSION,
    'x-restli-protocol-version': '2.0.0',
    accept: 'application/json',
  });

  return {
    kind: 'linkedin',

    async deliver(input: DeliveryInput) {
      verifySocialDeliveryInput(input, LINKEDIN_DELIVERY_FORMATS, 'linkedin');

      const prior = getSocialProgress(input);
      let assetUrn = prior?.assetUrn;
      let postUrn = prior?.postUrn;

      if (postUrn) {
        return {
          remoteId: postUrn,
          url: linkedinPostFeedUrl(postUrn),
          transformation: 'provider-managed',
        };
      }

      const token = await resolveLinkedinToken(secret, authorUrn, tokenUrl, socialFetch);
      const isPdf = input.format.toLowerCase() === 'pdf';

      if (!assetUrn) {
        const initPath = isPdf
          ? '/rest/documents?action=initializeUpload'
          : '/rest/images?action=initializeUpload';
        const initRes = await socialFetch(`${apiBase}${initPath}`, {
          method: 'POST',
          headers: {
            ...restHeaders(token),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            initializeUploadRequest: {
              owner: authorUrn,
            },
          }),
        });
        if (!initRes.ok) {
          await initRes.body?.cancel().catch(() => {});
          throw new Error(`linkedin initializeUpload failed (${initRes.status})`);
        }
        const initJson = await readBoundedJson<{ value?: Record<string, unknown> }>(
          initRes,
          'linkedin initializeUpload',
        );
        const value = initJson.value && typeof initJson.value === 'object' ? initJson.value : {};
        const uploadUrlRaw = value.uploadUrl;
        const uploadUrl = validateHttpsServiceUrl(uploadUrlRaw, 'linkedin uploadUrl').toString();
        const candidateUrn = isPdf
          ? (typeof value.document === 'string' ? value.document.trim() : '')
          : (typeof value.image === 'string' ? value.image.trim() : '');
        if (!candidateUrn || !ASSET_URN_RE.test(candidateUrn)) {
          throw new Error('linkedin initializeUpload returned no valid asset URN');
        }

        await input.authorize?.();
        const putRes = await socialFetch(uploadUrl, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': input.contentType,
            'content-length': String(input.bytes.byteLength),
          },
          body: Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
        });
        if (!putRes.ok) {
          await putRes.body?.cancel().catch(() => {});
          throw new Error(`linkedin media upload PUT failed (${putRes.status})`);
        }
        await readBoundedResponseText(putRes, 'linkedin media upload PUT');

        assetUrn = candidateUrn;
        await saveSocialProgress(input, { phase: 'uploaded', assetUrn });
      }

      const editorial = extractDeliveryEditorial(input);
      const commentary = composeSocialPostText(editorial, input.name, LINKEDIN_MAX_COMMENTARY);
      const altText = resolveAltText(editorial, input.name);
      const docTitle = editorial?.title?.trim() || altText;
      const mediaContent: Record<string, unknown> = isPdf
        ? { id: assetUrn, title: docTitle }
        : {
            id: assetUrn,
            altText,
            ...(editorial?.title?.trim() ? { title: editorial.title.trim() } : {}),
          };

      await input.authorize?.();
      const postRes = await socialFetch(`${apiBase}/rest/posts`, {
        method: 'POST',
        headers: {
          ...restHeaders(token),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          author: authorUrn,
          commentary,
          visibility,
          distribution: {
            feedDistribution: 'MAIN_FEED',
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          content: {
            media: mediaContent,
          },
          lifecycleState: 'PUBLISHED',
          isReshareDisabledByAuthor: false,
        }),
      });
      if (!postRes.ok) {
        await postRes.body?.cancel().catch(() => {});
        throw new Error(`linkedin post publish failed (${postRes.status})`);
      }

      const headerUrn = postRes.headers.get('x-restli-id')?.trim()
        || postRes.headers.get('x-linkedin-id')?.trim()
        || '';
      const postBody = await readBoundedJson<{ id?: unknown }>(postRes, 'linkedin post publish');
      const resolvedPostUrn = headerUrn || (typeof postBody.id === 'string' ? postBody.id.trim() : '');
      if (!resolvedPostUrn || !POST_URN_RE.test(resolvedPostUrn)) {
        throw new Error('linkedin post publish returned no valid post URN');
      }
      postUrn = resolvedPostUrn;

      const feedUrl = linkedinPostFeedUrl(postUrn);
      await saveSocialProgress(input, {
        phase: 'completed',
        remoteId: postUrn,
        assetUrn,
        postUrn,
        url: feedUrl,
      });

      return {
        remoteId: postUrn,
        url: feedUrl,
        transformation: 'provider-managed',
      };
    },
  };
}
