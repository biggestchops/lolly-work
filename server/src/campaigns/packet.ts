// SPDX-License-Identifier: MPL-2.0
import { readBlobBody, type BlobStore } from '../blobs/types.ts';
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { DeliveryPacketInput } from '../delivery/types.ts';
import type { RenderRecord } from '../renders/types.ts';
import { cellMatchesSelector } from './slices.ts';
import type {
  CampaignCellRecord,
  CampaignEditionRecord,
  CampaignRecord,
  CampaignSliceApprovalRecord,
  CmpBriefSnapshot,
  DataBindingSnapshot,
} from './types.ts';

export const RELEASE_PACKET_SCHEMA = 'lolly/release-packet-v1' as const;
export const MAX_PACKET_BYTES = 2 * 1024 * 1024;

export interface ReleasePacketV1 {
  schema: typeof RELEASE_PACKET_SCHEMA;
  deliveryId: string;
  createdAt: string;
  campaign: {
    id: string;
    name: string;
    editionId: string;
    editionNumber: number;
    cellKey: string;
    coordinates: Record<string, string>;
  };
  artifact: {
    name: string;
    format: string;
    contentType: string;
    size: number;
    sha256: string;
    renderId: string;
    reusedFromEditionId: string | null;
    dependencyHash: string;
    evidenceId: string | null;
  };
  inputs: {
    toolId: string;
    resolvedInputs: Record<string, unknown>;
    bindingRowDigest: string | null;
    sourceSnapshots: DataBindingSnapshot[];
    cmpBrief: CmpBriefSnapshot | null;
  };
  approvals: Array<{
    sliceKey: string;
    selector: Record<string, string>;
    state: string;
    cellsDigest: string;
    approvalId: string | null;
    decidedBy: string | null;
    carriedFromEditionId: string | null;
    updatedAt: string;
  }>;
  schedule: {
    targetAt: string | null;
    publishAt: string | null;
    deliverNotBefore: string | null;
  };
}

export function packetBlobKeyFor(deliveryId: string): string {
  return `deliveries/${deliveryId}/packet.json`;
}

export function buildReleasePacket(params: {
  deliveryId: string;
  createdAt: string;
  campaign: CampaignRecord;
  edition: CampaignEditionRecord;
  cell: CampaignCellRecord;
  render: RenderRecord;
  name: string;
  format: string;
  contentType: string;
  size: number;
  sha256: string;
  sliceApprovals: readonly CampaignSliceApprovalRecord[];
  deliverNotBefore?: string;
}): { packet: ReleasePacketV1; bytes: Uint8Array; sha256: string; blobKey: string } {
  const coveringApprovals = params.sliceApprovals
    .filter((sa) => cellMatchesSelector(params.cell, sa.selector))
    .sort((a, b) => a.sliceKey.localeCompare(b.sliceKey))
    .map((sa) => ({
      sliceKey: sa.sliceKey,
      selector: structuredClone(sa.selector),
      state: sa.state,
      cellsDigest: sa.cellsDigest,
      approvalId: sa.approvalId ?? null,
      decidedBy: sa.decidedBy ?? null,
      carriedFromEditionId: sa.carriedFromEditionId ?? null,
      updatedAt: sa.updatedAt,
    }));

  const packet: ReleasePacketV1 = {
    schema: RELEASE_PACKET_SCHEMA,
    deliveryId: params.deliveryId,
    createdAt: params.createdAt,
    campaign: {
      id: params.campaign.id,
      name: params.campaign.name,
      editionId: params.edition.id,
      editionNumber: params.edition.editionNumber,
      cellKey: params.cell.cellKey,
      coordinates: structuredClone(params.cell.coordinates),
    },
    artifact: {
      name: params.name,
      format: params.format,
      contentType: params.contentType,
      size: params.size,
      sha256: params.sha256,
      renderId: params.render.id,
      reusedFromEditionId: params.cell.reusedFromEditionId ?? null,
      dependencyHash: params.cell.dependencyHash,
      evidenceId: params.render.output?.evidence?.id ?? null,
    },
    inputs: {
      toolId: params.cell.toolId,
      resolvedInputs: structuredClone(params.cell.resolvedInputs),
      bindingRowDigest: params.cell.bindingRowDigest ?? null,
      sourceSnapshots: structuredClone(params.edition.sourceSnapshots),
      cmpBrief: params.edition.cmpBrief ? structuredClone(params.edition.cmpBrief) : null,
    },
    approvals: coveringApprovals,
    schedule: {
      targetAt: params.cell.targetAt ?? params.edition.targetAt ?? params.campaign.targetAt ?? null,
      publishAt: params.cell.publishAt ?? params.edition.publishAt ?? params.campaign.publishAt ?? null,
      deliverNotBefore: params.deliverNotBefore ?? null,
    },
  };

  const jsonText = canonicalJson(packet);
  const bytes = new Uint8Array(Buffer.from(jsonText, 'utf8'));
  const sha256 = sha256Hex(bytes);
  return {
    packet,
    bytes,
    sha256,
    blobKey: packetBlobKeyFor(params.deliveryId),
  };
}

export async function storeReleasePacket(
  blobs: BlobStore,
  built: { bytes: Uint8Array; sha256: string; blobKey: string },
): Promise<void> {
  await blobs.put(built.blobKey, Buffer.from(built.bytes), 'application/json');
}

export async function loadReleasePacket(
  blobs: BlobStore,
  blobKey: string,
  expectedSha256: string,
): Promise<DeliveryPacketInput> {
  const stored = await blobs.get(blobKey);
  if (!stored) throw new Error('release packet sidecar bytes are unavailable');
  const buf = await readBlobBody(stored.body, MAX_PACKET_BYTES);
  const bytes = new Uint8Array(buf);
  const actualSha = sha256Hex(bytes);
  if (actualSha !== expectedSha256.toLowerCase()) {
    throw new Error('release packet sidecar digest mismatch');
  }
  const json = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  return { bytes, sha256: actualSha, json };
}
