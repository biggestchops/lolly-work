// SPDX-License-Identifier: MPL-2.0
/** Mounted release identity is immutable; user grants have a separate revision. */
import { createHash, webcrypto } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { safeDirectory, safeFile } from '../api/file-delivery.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { CatalogPublication } from '../store/types.ts';
import { completeToolFileDigests, type CatalogSigning } from './signing.ts';
import enginePin from '../../../engine-pin.json' with { type: 'json' };

export type CatalogPublicationErrorCode = 'PACK_MODIFIED_AFTER_SIGNING' | 'CATALOG_PUBLICATION_INVALID';

export class CatalogPublicationError extends Error {
  readonly status = 503;
  readonly code: CatalogPublicationErrorCode;
  readonly detail?: Record<string, unknown>;
  constructor(code: CatalogPublicationErrorCode, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = 'CatalogPublicationError';
    this.code = code;
    this.detail = detail;
  }
}

export function publicationRejectedError(
  accepted: { generation: number; digest: string },
  source: CatalogPublication,
): Error & { status: number; code: string; detail: Record<string, unknown> } {
  return Object.assign(
    new Error(
      `Catalog source publication is older or conflicts with the accepted release (accepted generation ${accepted.generation} digest ${accepted.digest.slice(0, 16)}, source generation ${source.generation} digest ${source.digest.slice(0, 16)}; run "lw catalog accept --reset" after verifying the mounted pack)`,
    ),
    {
      status: 503,
      code: 'PUBLICATION_REJECTED',
      detail: {
        acceptedGeneration: accepted.generation,
        acceptedDigest: accepted.digest,
        sourceGeneration: source.generation,
        sourceDigest: source.digest,
      },
    },
  );
}

interface SourceEnvelope {
  seq?: number; indexHash: string; files: Record<string, string>;
  assetIndexHash?: string; slimHash?: string; [key: string]: unknown;
}
interface Verifier {
  verifyEnvelopeSignature?(envelope: SourceEnvelope, key: webcrypto.CryptoKey): Promise<{ ok: boolean; reason?: string }>;
  verifyCatalogEnvelope(envelope: SourceEnvelope, bytes: Uint8Array, key: webcrypto.CryptoKey): Promise<{ ok: boolean; reason?: string }>;
}

const invalid = (detail?: string) => new CatalogPublicationError(
  'CATALOG_PUBLICATION_INVALID',
  detail ? `Mounted catalog publication could not be verified: ${detail}` : 'Mounted catalog publication could not be verified',
);

const modified = (
  file: string,
  signedSha256: string | null,
  actualSha256: string | null,
  reason = signedSha256 === null ? 'was added after signing' : actualSha256 === null ? 'is missing after signing' : 'was modified after signing',
) => new CatalogPublicationError(
  'PACK_MODIFIED_AFTER_SIGNING',
  `Mounted catalog publication could not be verified: ${file} ${reason} (signed ${signedSha256 ? signedSha256.slice(0, 16) : 'absent'}, actual ${actualSha256 ? actualSha256.slice(0, 16) : 'missing'})`,
  { file, signedSha256, actualSha256 },
);

function normalizeCatalogAssetPath(value: string): string | null {
  const clean = value.split(/[?#]/, 1)[0] ?? '';
  if (!clean || clean.split('/').includes('..')) return null;
  if (clean.startsWith('/catalog/assets/')) return clean.slice(1);
  if (clean.startsWith('catalog/assets/')) return clean;
  if (clean.startsWith('assets/')) return `catalog/${clean}`;
  return null;
}

function collectAssetIndexReferences(
  parsed: unknown,
  manifest: Record<string, string>,
): { allowed: Set<string>; formatHashes: Map<string, string> } {
  const allowed = new Set<string>();
  const formatHashes = new Map<string, string>();
  let visited = 0;
  const walk = (node: unknown, depth: number): void => {
    if (++visited > 200_000 || depth > 24) return;
    if (typeof node === 'string') {
      const rel = normalizeCatalogAssetPath(node);
      if (rel) {
        allowed.add(rel);
        const sha = manifest[rel];
        if (sha) allowed.add(rel.replace(/(\.[a-z0-9]{1,16})$/i, `.${sha.slice(0, 16)}$1`));
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (node && typeof node === 'object') {
      for (const item of Object.values(node)) walk(item, depth + 1);
    }
  };
  walk(parsed, 0);

  const assets = (parsed && typeof parsed === 'object' && Array.isArray((parsed as { assets?: unknown }).assets))
    ? (parsed as { assets: Array<Record<string, unknown>> }).assets
    : [];
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    const formats: unknown[] = [
      ...(Array.isArray(asset.formats) ? asset.formats : []),
      ...(asset.locales && typeof asset.locales === 'object' && !Array.isArray(asset.locales)
        ? Object.values(asset.locales as Record<string, unknown>).flatMap(v => Array.isArray(v) ? v : [])
        : []),
    ];
    for (const fmt of formats) {
      if (!fmt || typeof fmt !== 'object') continue;
      const url = (fmt as { url?: unknown }).url;
      const checksum = (fmt as { checksum?: unknown }).checksum;
      if (typeof url !== 'string' || typeof checksum !== 'string' || !/^sha256-[A-Za-z0-9+/]+=*$/.test(checksum)) continue;
      const raw = Buffer.from(checksum.slice(7), 'base64');
      if (raw.length !== 32) continue;
      const rel = url.startsWith('/catalog/') ? url.slice(1) : normalizeCatalogAssetPath(url);
      if (rel && !rel.split('/').includes('..')) formatHashes.set(rel, raw.toString('hex'));
    }
  }
  return { allowed, formatHashes };
}

/** Called once for an immutable mounted release, never for a mutable brand projection. */
export async function catalogPublication(options: {
  pack: string; generation?: number; publicKey?: Record<string, unknown>; signing: CatalogSigning | null;
  /** The delivery service's verified, immutable source map, shared with startup. */
  fileDigests?: () => Promise<Record<string, string>>;
}): Promise<CatalogPublication> {
  const root = await realpath(resolve(options.pack)), manifest: Record<string, string> = {};
  let count = 0;
  const visit = async (rel: string, depth = 0): Promise<void> => {
    if (depth > 32) throw invalid();
    if (!await safeDirectory(root, rel)) return;
    for (const entry of (await readdir(join(root, rel), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (/[\\\x00-\x1f]/.test(entry.name)) continue;
      if (++count > 100000) throw invalid();
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory() || (entry.isSymbolicLink() && await safeDirectory(root, path))) await visit(path, depth + 1);
      else {
        const file = await safeFile(root, path);
        if (!file) continue;
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(file.path)) hash.update(bytes);
        manifest[path] = hash.digest('hex');
      }
    }
  };
  for (const rel of ['catalog', 'tools', 'packs', 'brands']) {
    const entry = await lstat(join(root, rel)).catch(() => null);
    if (entry?.isSymbolicLink()) {
      const target = relative(root, await realpath(join(root, rel)));
      if (target.startsWith('..') || !await safeDirectory(root, rel)) throw invalid();
      // Profile-selection aliases are mutable; their complete sources are covered below.
      if (/^(brands|packs)[/\\]/.test(target)) continue;
    }
    await visit(rel);
  }
  for (const rel of ['profiles.json', 'brands.json']) {
    const file = await safeFile(root, rel); if (file) manifest[rel] = sha256Hex(await readFile(file.path));
  }
  // Source and bundled hosts bind the same committed JSON value, without a path fallback.
  const digest = sha256Hex(canonicalJson({ files: manifest, enginePin: sha256Hex(canonicalJson(enginePin)) }));
  let generation = options.generation ?? 0;
  const envelopeFile = await safeFile(root, 'catalog/tools/index.sig.json');
  if (envelopeFile) {
    let envelope: SourceEnvelope;
    try { envelope = JSON.parse(await readFile(envelopeFile.path, 'utf8')) as SourceEnvelope; }
    catch { throw invalid('catalog/tools/index.sig.json is not valid JSON'); }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw invalid('catalog/tools/index.sig.json is malformed');
    if (Object.hasOwn(envelope, 'seq')) {
      if (!Number.isSafeInteger(envelope.seq) || envelope.seq! <= 0) throw invalid('catalog/tools/index.sig.json has an invalid sequence');
      const jwk = options.publicKey ?? await options.signing?.publicKey().catch(() => undefined);
      if (!jwk) throw invalid('no catalog verification key is configured');
      let key: webcrypto.CryptoKey;
      let verifier: Verifier;
      try {
        key = await webcrypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        const module: string = '@lolly/engine';
        verifier = await import(module) as Verifier;
      } catch {
        throw invalid('catalog verification key could not be loaded');
      }

      const indexBytes = await readFile(join(root, 'catalog/tools/index.json')).catch(() => null);
      if (verifier.verifyEnvelopeSignature) {
        const sigVerdict = await verifier.verifyEnvelopeSignature(envelope, key).catch(() => ({ ok: false, reason: 'invalid signature' }));
        if (!sigVerdict.ok) {
          throw new CatalogPublicationError(
            'PACK_MODIFIED_AFTER_SIGNING',
            `Mounted catalog publication could not be verified: catalog/tools/index.sig.json failed signature verification (${sigVerdict.reason ?? 'invalid signature'})`,
            { file: 'catalog/tools/index.sig.json' },
          );
        }
        const actualIndexHash = indexBytes ? sha256Hex(indexBytes) : null;
        if (typeof envelope.indexHash !== 'string' || actualIndexHash !== envelope.indexHash) {
          throw modified('catalog/tools/index.json', typeof envelope.indexHash === 'string' ? envelope.indexHash : null, actualIndexHash);
        }
      } else {
        if (!indexBytes) throw modified('catalog/tools/index.json', typeof envelope.indexHash === 'string' ? envelope.indexHash : null, null);
        const verdict = await verifier.verifyCatalogEnvelope(envelope, indexBytes, key).catch(() => ({ ok: false }));
        if (!verdict.ok) {
          const actualIndexHash = sha256Hex(indexBytes);
          if (typeof envelope.indexHash === 'string' && actualIndexHash !== envelope.indexHash) {
            throw modified('catalog/tools/index.json', envelope.indexHash, actualIndexHash);
          }
          throw new CatalogPublicationError(
            'PACK_MODIFIED_AFTER_SIGNING',
            'Mounted catalog publication could not be verified: catalog/tools/index.sig.json failed signature verification',
            { file: 'catalog/tools/index.sig.json' },
          );
        }
      }

      let files: Record<string, string>;
      try {
        files = await (options.fileDigests?.() ?? completeToolFileDigests(root));
      } catch (err) {
        throw new CatalogPublicationError(
          'PACK_MODIFIED_AFTER_SIGNING',
          `Mounted catalog publication could not be verified: ${(err as Error).message}`,
        );
      }
      const signedFiles = envelope.files && typeof envelope.files === 'object' && !Array.isArray(envelope.files)
        ? envelope.files
        : {};
      for (const rel of Object.keys(signedFiles).sort()) {
        if (!Object.hasOwn(files, rel)) throw modified(`tools/${rel}`, signedFiles[rel]!, null);
        if (files[rel] !== signedFiles[rel]) throw modified(`tools/${rel}`, signedFiles[rel]!, files[rel]!);
      }
      for (const rel of Object.keys(files).sort()) {
        if (!Object.hasOwn(signedFiles, rel)) throw modified(`tools/${rel}`, null, files[rel]!);
      }

      for (const [field, path] of [['assetIndexHash', 'catalog/assets/index.json'], ['slimHash', 'catalog/tools/index.slim.json']] as const) {
        if (envelope[field] !== undefined) {
          if (typeof envelope[field] !== 'string') throw invalid(`${path} has an invalid signed digest`);
          const bytes = await readFile(join(root, path)).catch(() => null);
          const actual = bytes ? sha256Hex(bytes) : null;
          if (actual !== envelope[field]) throw modified(path, envelope[field], actual);
        }
      }

      const assetDiskPaths = Object.keys(manifest).filter(path => path.startsWith('catalog/assets/')).sort();
      if (assetDiskPaths.length > 0) {
        const allowedAssets = new Set<string>();
        const assetIndexSha = manifest['catalog/assets/index.json'];
        if (assetIndexSha) {
          if (envelope.assetIndexHash !== undefined && assetIndexSha !== envelope.assetIndexHash) {
            throw modified('catalog/assets/index.json', envelope.assetIndexHash, assetIndexSha);
          }
          allowedAssets.add('catalog/assets/index.json');
          allowedAssets.add(`catalog/assets/index.${assetIndexSha.slice(0, 16)}.json`);
          let parsedAssets: unknown;
          try { parsedAssets = JSON.parse(await readFile(join(root, 'catalog/assets/index.json'), 'utf8')); }
          catch { throw modified('catalog/assets/index.json', envelope.assetIndexHash ?? null, assetIndexSha, 'is not valid JSON after signing'); }
          const { allowed, formatHashes } = collectAssetIndexReferences(parsedAssets, manifest);
          for (const item of allowed) allowedAssets.add(item);
          for (const [rel, expectedSha] of formatHashes) {
            const actualSha = manifest[rel];
            if (actualSha && actualSha !== expectedSha) throw modified(rel, expectedSha, actualSha);
          }
        }
        const deliveryManifest = await safeFile(root, 'catalog/delivery-manifest.json');
        if (deliveryManifest && deliveryManifest.size <= 16 * 1024 * 1024) {
          try {
            const inv = JSON.parse(await readFile(deliveryManifest.path, 'utf8')) as { version?: unknown; files?: Array<{ path?: unknown; sha256?: unknown }> };
            if (inv?.version === 1 && Array.isArray(inv.files)) {
              for (const row of inv.files) {
                if (typeof row?.path !== 'string' || typeof row?.sha256 !== 'string' || !row.path.startsWith('catalog/assets/')) continue;
                const addr = /^(.*)\.([0-9a-f]{16})(\.[a-z0-9]{1,16})$/i.exec(row.path);
                if (!addr || !row.sha256.startsWith(addr[2]!.toLowerCase()) || manifest[row.path] !== row.sha256) continue;
                const unaddressed = `${addr[1]}${addr[3]}`;
                if (unaddressed === 'catalog/assets/index.json' || allowedAssets.has(unaddressed)) allowedAssets.add(row.path);
              }
            }
          } catch { /* delivery-manifest is optional */ }
        }
        for (const path of assetDiskPaths) {
          const basePath = path.replace(/\.(?:gz|br)$/, '');
          if (basePath !== path && !manifest[basePath]) throw modified(path, null, manifest[path]!);
          if (!allowedAssets.has(basePath)) throw modified(path, null, manifest[path]!);
        }
      }

      generation = Math.max(generation, envelope.seq!);
    }
  }
  return { generation, digest };
}
