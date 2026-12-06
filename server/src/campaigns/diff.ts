// SPDX-License-Identifier: MPL-2.0
import type { ProductionCheck, ProductionComparison, ProductionPixels } from '@lolly/engine/production/types';
import { readBlobBody, type BlobStore } from '../blobs/types.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { RenderRecord } from '../renders/types.ts';
import type { Store } from '../store/types.ts';
import type { CampaignCellRecord, CampaignEditionRecord } from './types.ts';

const PROD_SPECIFIER: string = '@lolly/engine/production';
const ENGINE_SPECIFIER: string = '@lolly/engine';
const MAX_DIFF_PIXELS = 16_000_000;
const MAX_DIFF_BYTES = 32 * 1024 * 1024;

interface ProductionCompareModule {
  compareProductionPixels(
    a: ProductionPixels | undefined,
    b: ProductionPixels | undefined,
    policy: ProductionComparison,
    signal?: AbortSignal,
  ): ProductionCheck[];
}

interface PngUnfilterModule {
  unfilterPng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } | null;
}

export interface InputFieldDiff {
  key: string;
  kind: 'added' | 'removed' | 'changed';
  from?: unknown;
  to?: unknown;
}

export interface CellAppearanceDiff {
  widthA: number;
  heightA: number;
  widthB: number;
  heightB: number;
  dimensionsMatch: boolean;
  changedFraction: number | null;
  checks: ProductionCheck[];
}

export interface CellArtifactDiff {
  fromRenderId: string | null;
  toRenderId: string | null;
  fromSha256: string | null;
  toSha256: string | null;
  fromBytes: number | null;
  toBytes: number | null;
  byteDelta: number | null;
  identicalBytes: boolean | null;
  appearance?: CellAppearanceDiff;
}

export interface CampaignCellDiff {
  cellKey: string;
  status: 'added' | 'removed' | 'modified' | 'unchanged';
  coordinates: Record<string, string>;
  reusedRender: boolean;
  dependencyHashFrom: string | null;
  dependencyHashTo: string | null;
  toolChanged: boolean;
  formatChanged: boolean;
  watermarkChanged: boolean;
  bindingRowDigestChanged: boolean;
  inputsDiff: InputFieldDiff[];
  artifact?: CellArtifactDiff;
}

export interface CampaignEditionDiffResult {
  campaignId: string;
  fromEdition: { id: string; editionNumber: number };
  toEdition: { id: string; editionNumber: number };
  summary: {
    totalCells: number;
    added: number;
    removed: number;
    modified: number;
    unchanged: number;
    reusedRenders: number;
  };
  cells: CampaignCellDiff[];
}

export interface DiffEditionInput {
  id: string;
  campaignId: string;
  principal: string;
  editionNumber: number;
  cells?: CampaignCellRecord[];
}

export interface DiffCampaignDeps {
  store?: Pick<Store, 'listCampaignCells' | 'getRender'>;
  blobs?: BlobStore;
  loadBytes?: (cell: CampaignCellRecord, render?: RenderRecord | null) => Promise<{ bytes: Uint8Array; format: string; sha256: string } | null>;
  comparisonPolicy?: Partial<Pick<ProductionComparison, 'maxChangedFraction' | 'channelTolerance' | 'regions'>>;
}

function diffInputs(a: Record<string, unknown>, b: Record<string, unknown>): InputFieldDiff[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const diffs: InputFieldDiff[] = [];
  for (const key of keys) {
    const inA = Object.hasOwn(a, key);
    const inB = Object.hasOwn(b, key);
    if (!inA && inB) {
      diffs.push({ key, kind: 'added', to: b[key] });
    } else if (inA && !inB) {
      diffs.push({ key, kind: 'removed', from: a[key] });
    } else if (canonicalJson(a[key]) !== canonicalJson(b[key])) {
      diffs.push({ key, kind: 'changed', from: a[key], to: b[key] });
    }
  }
  return diffs;
}

const RASTER_FORMATS = new Set(['png', 'apng', 'jpg', 'jpeg', 'webp', 'tiff']);

async function decodeRasterRgba(bytes: Uint8Array, format: string): Promise<ProductionPixels | undefined> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DIFF_BYTES) return undefined;
  try {
    const sharp = (await import('sharp')).default;
    const { data, info } = await sharp(Buffer.from(bytes), { limitInputPixels: MAX_DIFF_PIXELS })
      .timeout({ seconds: 10 })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.width > 0 && info.height > 0 && info.width * info.height <= MAX_DIFF_PIXELS) {
      return { width: info.width, height: info.height, rgba: new Uint8Array(data) };
    }
  } catch {
    if (format === 'png') {
      try {
        const eng = (await import(ENGINE_SPECIFIER)) as PngUnfilterModule;
        const decoded = eng.unfilterPng(bytes);
        if (decoded && decoded.width * decoded.height <= MAX_DIFF_PIXELS) {
          return { width: decoded.width, height: decoded.height, rgba: decoded.rgba };
        }
      } catch { /* unavailable */ }
    }
  }
  return undefined;
}

async function resolveCellArtifact(
  cell: CampaignCellRecord,
  principal: string,
  deps: DiffCampaignDeps,
): Promise<{ render: RenderRecord | null; bytes: Uint8Array | null; sha256: string | null; size: number | null; format: string }> {
  const format = cell.format.toLowerCase();
  const render = cell.renderId && deps.store ? await deps.store.getRender(cell.renderId, principal) : null;
  if (deps.loadBytes) {
    const custom = await deps.loadBytes(cell, render);
    if (custom) {
      return {
        render,
        bytes: custom.bytes,
        sha256: custom.sha256,
        size: custom.bytes.byteLength,
        format: custom.format.toLowerCase(),
      };
    }
  }
  if (!render || render.state !== 'succeeded' || !render.output || render.output.expiredAt || render.output.purgedAt) {
    return { render, bytes: null, sha256: render?.output?.sha256 ?? null, size: render?.output?.size ?? null, format };
  }
  if (!deps.blobs) {
    return { render, bytes: null, sha256: render.output.sha256, size: render.output.size, format };
  }
  const stored = await deps.blobs.get(render.output.ref);
  if (!stored || stored.stat.size > MAX_DIFF_BYTES) {
    return { render, bytes: null, sha256: render.output.sha256, size: render.output.size, format };
  }
  try {
    const buf = await readBlobBody(stored.body, MAX_DIFF_BYTES);
    const u8 = new Uint8Array(buf);
    return { render, bytes: u8, sha256: sha256Hex(u8), size: u8.byteLength, format };
  } catch {
    return { render, bytes: null, sha256: render.output.sha256, size: render.output.size, format };
  }
}

export async function diffCampaignEditions(
  editionA: DiffEditionInput | CampaignEditionRecord,
  editionB: DiffEditionInput | CampaignEditionRecord,
  deps: DiffCampaignDeps = {},
): Promise<CampaignEditionDiffResult> {
  const cellsA = ('cells' in editionA && editionA.cells)
    ? editionA.cells
    : deps.store ? await deps.store.listCampaignCells(editionA.id) : [];
  const cellsB = ('cells' in editionB && editionB.cells)
    ? editionB.cells
    : deps.store ? await deps.store.listCampaignCells(editionB.id) : [];

  const mapA = new Map(cellsA.map((c) => [c.cellKey, c]));
  const mapB = new Map(cellsB.map((c) => [c.cellKey, c]));
  const allKeys = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();

  const summary = {
    totalCells: allKeys.length,
    added: 0,
    removed: 0,
    modified: 0,
    unchanged: 0,
    reusedRenders: 0,
  };

  let prodMod: ProductionCompareModule | null = null;
  const loadProd = async (): Promise<ProductionCompareModule> => {
    prodMod ??= (await import(PROD_SPECIFIER)) as ProductionCompareModule;
    return prodMod;
  };

  const cellDiffs: CampaignCellDiff[] = [];

  for (const key of allKeys) {
    const a = mapA.get(key);
    const b = mapB.get(key);

    if (!a && b) {
      summary.added++;
      cellDiffs.push({
        cellKey: key,
        status: 'added',
        coordinates: b.coordinates,
        reusedRender: Boolean(b.reusedFromEditionId),
        dependencyHashFrom: null,
        dependencyHashTo: b.dependencyHash,
        toolChanged: false,
        formatChanged: false,
        watermarkChanged: false,
        bindingRowDigestChanged: false,
        inputsDiff: Object.keys(b.resolvedInputs).sort().map((k) => ({ key: k, kind: 'added', to: b.resolvedInputs[k] })),
      });
      continue;
    }

    if (a && !b) {
      summary.removed++;
      cellDiffs.push({
        cellKey: key,
        status: 'removed',
        coordinates: a.coordinates,
        reusedRender: false,
        dependencyHashFrom: a.dependencyHash,
        dependencyHashTo: null,
        toolChanged: false,
        formatChanged: false,
        watermarkChanged: false,
        bindingRowDigestChanged: false,
        inputsDiff: Object.keys(a.resolvedInputs).sort().map((k) => ({ key: k, kind: 'removed', from: a.resolvedInputs[k] })),
      });
      continue;
    }

    const cellFrom = a!;
    const cellTo = b!;
    const inputsDiff = diffInputs(cellFrom.resolvedInputs, cellTo.resolvedInputs);
    const toolChanged = cellFrom.toolId !== cellTo.toolId;
    const formatChanged = cellFrom.format.toLowerCase() !== cellTo.format.toLowerCase();
    const watermarkChanged = cellFrom.watermark !== cellTo.watermark;
    const bindingRowDigestChanged = (cellFrom.bindingRowDigest ?? null) !== (cellTo.bindingRowDigest ?? null);
    const depChanged = cellFrom.dependencyHash !== cellTo.dependencyHash;
    const reusedRender = Boolean(cellTo.reusedFromEditionId) || (Boolean(cellFrom.renderId) && cellFrom.renderId === cellTo.renderId);
    if (reusedRender) summary.reusedRenders++;

    const artA = await resolveCellArtifact(cellFrom, editionA.principal, deps);
    const artB = await resolveCellArtifact(cellTo, editionB.principal, deps);

    let appearance: CellAppearanceDiff | undefined;
    if (artA.bytes && artB.bytes && RASTER_FORMATS.has(artA.format) && RASTER_FORMATS.has(artB.format)) {
      const [pixA, pixB] = await Promise.all([
        decodeRasterRgba(artA.bytes, artA.format),
        decodeRasterRgba(artB.bytes, artB.format),
      ]);
      if (pixA && pixB) {
        const prod = await loadProd();
        const policy: ProductionComparison = {
          referenceSha256: artA.sha256 ?? sha256Hex(artA.bytes),
          maxChangedFraction: deps.comparisonPolicy?.maxChangedFraction ?? 0,
          channelTolerance: deps.comparisonPolicy?.channelTolerance ?? 0,
          regions: deps.comparisonPolicy?.regions ?? [],
        };
        const checks = prod.compareProductionPixels(pixA, pixB, policy);
        const whole = checks.find((c) => c.id === 'appearance.whole');
        appearance = {
          widthA: pixA.width,
          heightA: pixA.height,
          widthB: pixB.width,
          heightB: pixB.height,
          dimensionsMatch: pixA.width === pixB.width && pixA.height === pixB.height,
          changedFraction: typeof whole?.actual === 'number' ? whole.actual : null,
          checks,
        };
      }
    }

    const artifactChanged = Boolean(artA.sha256 && artB.sha256 && artA.sha256 !== artB.sha256);
    const isModified = depChanged || inputsDiff.length > 0 || toolChanged || formatChanged || watermarkChanged || bindingRowDigestChanged || artifactChanged;
    if (isModified) summary.modified++;
    else summary.unchanged++;

    const artifact: CellArtifactDiff | undefined = (cellFrom.renderId || cellTo.renderId || artA.sha256 || artB.sha256)
      ? {
          fromRenderId: cellFrom.renderId ?? null,
          toRenderId: cellTo.renderId ?? null,
          fromSha256: artA.sha256,
          toSha256: artB.sha256,
          fromBytes: artA.size,
          toBytes: artB.size,
          byteDelta: artA.size !== null && artB.size !== null ? artB.size - artA.size : null,
          identicalBytes: artA.sha256 && artB.sha256 ? artA.sha256 === artB.sha256 : null,
          ...(appearance ? { appearance } : {}),
        }
      : undefined;

    cellDiffs.push({
      cellKey: key,
      status: isModified ? 'modified' : 'unchanged',
      coordinates: cellTo.coordinates,
      reusedRender,
      dependencyHashFrom: cellFrom.dependencyHash,
      dependencyHashTo: cellTo.dependencyHash,
      toolChanged,
      formatChanged,
      watermarkChanged,
      bindingRowDigestChanged,
      inputsDiff,
      ...(artifact ? { artifact } : {}),
    });
  }

  return {
    campaignId: editionB.campaignId,
    fromEdition: { id: editionA.id, editionNumber: editionA.editionNumber },
    toEdition: { id: editionB.id, editionNumber: editionB.editionNumber },
    summary,
    cells: cellDiffs,
  };
}
