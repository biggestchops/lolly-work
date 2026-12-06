// SPDX-License-Identifier: MPL-2.0
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { RenderRecord } from '../renders/types.ts';
import type { CampaignCellRecord } from './types.ts';

export interface CellDependencyInput {
  toolId: string;
  format: string;
  resolvedInputs: Record<string, unknown>;
  bindingRowDigest?: string | null;
  watermark?: boolean;
}

export function computeCellDependencyHash(cell: CellDependencyInput): string {
  return sha256Hex(canonicalJson({
    v: 1,
    toolId: cell.toolId,
    format: cell.format.trim().toLowerCase(),
    resolvedInputs: cell.resolvedInputs,
    bindingRowDigest: cell.bindingRowDigest ?? null,
    watermark: cell.watermark === true,
  }));
}

export function formatCellKey(coordinates: Record<string, string>, explicitKey?: string): string {
  const trimmed = explicitKey?.trim();
  if (trimmed) return trimmed;
  const keys = Object.keys(coordinates).sort();
  if (!keys.length) return 'default';
  return keys.map((k) => `${k}=${coordinates[k]}`).join('&');
}

export interface PlannedCellReuse {
  reused: boolean;
  renderId?: string;
  reusedFromEditionId?: string;
}

export async function planCellReuse(
  nextCell: Pick<CampaignCellRecord, 'cellKey' | 'dependencyHash'>,
  priorCellsByKey: ReadonlyMap<string, CampaignCellRecord>,
  loadRender: (renderId: string) => Promise<RenderRecord | null>,
): Promise<PlannedCellReuse> {
  const prior = priorCellsByKey.get(nextCell.cellKey);
  if (!prior || prior.dependencyHash !== nextCell.dependencyHash || !prior.renderId) {
    return { reused: false };
  }
  const render = await loadRender(prior.renderId);
  if (!render || render.state !== 'succeeded' || !render.output || render.output.expiredAt || render.output.purgedAt) {
    return { reused: false };
  }
  return {
    reused: true,
    renderId: prior.renderId,
    reusedFromEditionId: prior.reusedFromEditionId ?? prior.editionId,
  };
}
