// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { INERT_BYTE_HEADERS } from '../api/file-delivery.ts';
import { JSON_BODY_CONTROL_BYTES, JSON_BODY_DEFAULT_BYTES, JSON_BODY_MEDIUM_BYTES } from '../api/body-limits.ts';
import { readJson, sendError, sendJson, type createRouter } from '../api/router.ts';
import {
  applyAction,
  createApproval,
  currentStep,
  isEligible,
  isTerminal,
  type Approval,
  type Chain,
} from '../approvals/engine.ts';
import { APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE, replaceApproval } from '../approvals/revision.ts';
import { resolveBindingWithSnapshot, type BindingResolverDeps } from '../automation/bindings.ts';
import { readBlobBody, type BlobStore } from '../blobs/types.ts';
import { verifyLollyExport } from '../catalog/publish.ts';
import { parseHostedProviderRef } from '../catalog/providers/asset-resolver.ts';
import { deliveryContentType, destinationAvailableTo, destinationVersion } from '../delivery/destinations.ts';
import type { ConfigDeliveryDestination, DeliveryRecord } from '../delivery/types.ts';
import { canonicalJson, randomId, sha256Hex } from '../lib/crypto.ts';
import { evaluate, type Role } from '../rbac/evaluate.ts';
import { parseRenderSpec, renderWire } from '../renders/request.ts';
import type { DurableRenders } from '../renders/routes.ts';
import { RenderResourceError, type RenderRecord, type RenderSpec } from '../renders/types.ts';
import type { Store, UserRecord } from '../store/types.ts';
import {
  mintCampaignCalendarToken,
  serializeCampaignIcs,
  verifyCampaignCalendarToken,
} from './calendar.ts';
import type { CmpBriefSnapshot } from './types.ts';
import { computeCellDependencyHash, formatCellKey, planCellReuse } from './dependency.ts';
import { diffCampaignEditions } from './diff.ts';
import { buildReleasePacket, storeReleasePacket } from './packet.ts';
import {
  carryForwardSliceApprovals,
  cellMatchesSelector,
  computeSliceDigest,
  formatSliceKey,
  matchSliceCells,
  normalizeSliceSelector,
} from './slices.ts';
import type {
  CampaignBindingSpec,
  CampaignCellRecord,
  CampaignCellSeed,
  CampaignEditionRecord,
  CampaignMatrixOverride,
  CampaignMilestone,
  CampaignRecord,
  CampaignSliceApprovalRecord,
  CampaignSpec,
  CmpBriefReference,
  DataBindingSnapshot,
} from './types.ts';

export interface CampaignCaller {
  user: UserRecord;
  principal: string;
  groups: string[];
}

export interface CampaignRoutesDeps {
  store: Store;
  blobs: BlobStore;
  baseUrl: string;
  maxDeliveryBytes: number;
  linkSecret: string;
  linkVerifySecrets: readonly string[];
  authenticate: (req: IncomingMessage) => Promise<CampaignCaller | null>;
  resolveCallerByPrincipal: (principal: string) => Promise<CampaignCaller | null>;
  durableRenders: DurableRenders;
  bindingResolverFor: (groups: string[]) => BindingResolverDeps;
  readCmpBrief?: (ref: CmpBriefReference, groups: string[]) => Promise<CmpBriefSnapshot>;
  declaredToolInputIds?: (toolId: string, groups: string[]) => Promise<ReadonlySet<string> | null>;
  destinations: ReadonlyMap<string, ConfigDeliveryDestination>;
  destinationSecrets: ReadonlyMap<string, string>;
  runDelivery: (delivery: DeliveryRecord, supplied?: Uint8Array, nowIso?: string) => Promise<DeliveryRecord>;
  deliveryWire: (delivery: DeliveryRecord) => Record<string, unknown>;
  approvalAskingToken?: (req: IncomingMessage) => Promise<unknown>;
  audit: (principal: string, action: string, subject: string, facts: Record<string, unknown>) => Promise<void>;
  now?: () => Date;
}

export interface CampaignService {
  createEditionForPrincipal: (
    principal: string,
    campaignId: string,
    rawBody: Record<string, unknown>,
    idempotencyKey?: string,
  ) => Promise<{
    campaign: CampaignRecord;
    edition: CampaignEditionRecord;
    cells: CampaignCellRecord[];
    sliceApprovals: CampaignSliceApprovalRecord[];
    reusedIdempotency: boolean;
  }>;
  settleSliceApproval: (approval: Approval, actorId: string) => Promise<boolean>;
}

class CampaignHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}

const MAX_CAMPAIGN_CELLS = 200;
const CELL_KEY_SAFE = /^[A-Za-z0-9][A-Za-z0-9_.=&:-]{0,199}$/;

function parseIsoTimestamp(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} must be an ISO-8601 timestamp string`);
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', `${fieldName} is not a valid ISO-8601 timestamp`);
  }
  return new Date(ms).toISOString();
}

function parseCoordinates(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'coordinates must be an object of string pairs');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 16) throw new CampaignHttpError(400, 'INVALID_INPUT', 'at most 16 coordinates per cell');
  const out: Record<string, string> = {};
  for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid coordinate key: ${k}`);
    }
    if (typeof v !== 'string' || !v.trim() || v.length > 200 || /[&=\r\n]/.test(v)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid coordinate value for ${k}`);
    }
    out[k] = v.trim();
  }
  return out;
}

function parseAxes(raw: unknown): Record<string, string[]> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'axes must map dimension names to non-empty string arrays');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) return undefined;
  if (entries.length > 8) throw new CampaignHttpError(400, 'INVALID_INPUT', 'axes supports at most 8 dimensions');
  const axes: Record<string, string[]> = {};
  let product = 1;
  for (const [axis, values] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(axis)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid axis name: ${axis}`);
    }
    if (!Array.isArray(values) || !values.length || values.length > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `axis ${axis} must be a non-empty array`);
    }
    const clean = values.map((v) => {
      if (typeof v !== 'string' || !v.trim() || v.length > 200 || /[&=\r\n]/.test(v)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid axis value on ${axis}`);
      }
      return v.trim();
    });
    if (new Set(clean).size !== clean.length) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `duplicate axis values on ${axis}`);
    }
    product *= clean.length;
    if (product > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `campaign matrix exceeds ${MAX_CAMPAIGN_CELLS} cells`);
    }
    axes[axis] = clean;
  }
  return axes;
}

function parseMilestones(raw: unknown): CampaignMilestone[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 50) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'milestones must be an array of at most 50 entries');
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `milestone ${idx} must be an object`);
    }
    const m = item as Record<string, unknown>;
    const id = typeof m.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(m.id) ? m.id : `m${idx + 1}`;
    const title = typeof m.title === 'string' && m.title.trim() ? m.title.trim().slice(0, 200) : '';
    const at = parseIsoTimestamp(m.at, `milestones[${idx}].at`);
    if (!title || !at) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `milestone ${idx} requires title and at`);
    }
    return { id, title, at };
  });
}

function parseCmpBriefRef(raw: unknown): CmpBriefReference | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'cmpBrief must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const providerId = typeof obj.providerId === 'string' && obj.providerId.trim() ? obj.providerId.trim() : undefined;
  const destinationId = typeof obj.destinationId === 'string' && obj.destinationId.trim() ? obj.destinationId.trim() : undefined;
  const campaignId = typeof obj.campaignId === 'string' && obj.campaignId.trim() ? obj.campaignId.trim() : undefined;
  const taskId = typeof obj.taskId === 'string' && obj.taskId.trim() ? obj.taskId.trim() : undefined;
  if (!campaignId && !taskId) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'cmpBrief requires campaignId or taskId');
  }
  return {
    ...(providerId ? { providerId } : {}),
    ...(destinationId ? { destinationId } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

function parseBindingSpec(raw: unknown): CampaignBindingSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'binding must be an object');
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.source !== 'string' || !b.source.trim() || b.source.length > 2048) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'binding.source must be a data source URI');
  }
  if (b.sheet !== undefined && typeof b.sheet !== 'string' && (typeof b.sheet !== 'number' || !Number.isSafeInteger(b.sheet) || b.sheet < 0)) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'binding.sheet must be a sheet name or non-negative index');
  }
  const coordinateFields = Array.isArray(b.coordinateFields)
    ? b.coordinateFields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : undefined;
  return {
    source: b.source.trim(),
    ...(b.sheet !== undefined ? { sheet: b.sheet as string | number } : {}),
    ...(b.query && typeof b.query === 'object' && !Array.isArray(b.query) ? { query: structuredClone(b.query) as Record<string, unknown> } : {}),
    ...(b.as && typeof b.as === 'object' && !Array.isArray(b.as) ? { as: structuredClone(b.as) as Record<string, unknown> } : {}),
    ...(typeof b.keyField === 'string' && b.keyField.trim() ? { keyField: b.keyField.trim() } : {}),
    ...(coordinateFields?.length ? { coordinateFields } : {}),
    ...(typeof b.toolField === 'string' && b.toolField.trim() ? { toolField: b.toolField.trim() } : {}),
    ...(typeof b.formatField === 'string' && b.formatField.trim() ? { formatField: b.formatField.trim() } : {}),
  };
}

function parseCampaignSpec(raw: Record<string, unknown>): CampaignSpec {
  const axesSource = raw.axes ?? raw.matrix;
  const axes = parseAxes(axesSource);
  const cellsSource = raw.cells ?? raw.rows;
  let cells: CampaignCellSeed[] | undefined;
  if (cellsSource !== undefined) {
    if (!Array.isArray(cellsSource) || cellsSource.length > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `cells must be an array of at most ${MAX_CAMPAIGN_CELLS} items`);
    }
    cells = cellsSource.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${idx} must be an object`);
      }
      const c = item as Record<string, unknown>;
      const coordinates = parseCoordinates(c.coordinates);
      const explicitKey = typeof c.cellKey === 'string' ? c.cellKey : typeof c.key === 'string' ? c.key : undefined;
      if (explicitKey !== undefined && (!explicitKey.trim() || !CELL_KEY_SAFE.test(explicitKey.trim()))) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${idx} key is invalid`);
      }
      if (c.inputs !== undefined && (!c.inputs || typeof c.inputs !== 'object' || Array.isArray(c.inputs))) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${idx} inputs must be an object`);
      }
      return {
        ...(explicitKey ? { cellKey: explicitKey.trim() } : {}),
        ...(Object.keys(coordinates).length ? { coordinates } : {}),
        ...(typeof c.toolId === 'string' && c.toolId.trim() ? { toolId: c.toolId.trim() } : {}),
        ...(typeof c.format === 'string' && c.format.trim() ? { format: c.format.trim().toLowerCase() } : {}),
        ...(c.inputs ? { inputs: structuredClone(c.inputs) as Record<string, unknown> } : {}),
        ...(typeof c.watermark === 'boolean' ? { watermark: c.watermark } : {}),
        ...(c.targetAt !== undefined ? { targetAt: parseIsoTimestamp(c.targetAt, `cells[${idx}].targetAt`) } : {}),
        ...(c.publishAt !== undefined ? { publishAt: parseIsoTimestamp(c.publishAt, `cells[${idx}].publishAt`) } : {}),
      };
    });
  }

  let overrides: CampaignMatrixOverride[] | undefined;
  if (raw.overrides !== undefined) {
    if (!Array.isArray(raw.overrides) || raw.overrides.length > MAX_CAMPAIGN_CELLS * 2) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', 'overrides must be a bounded array');
    }
    overrides = raw.overrides.map((ov, idx) => {
      if (!ov || typeof ov !== 'object' || Array.isArray(ov)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `override ${idx} must be an object`);
      }
      const o = ov as Record<string, unknown>;
      const match = parseCoordinates(o.match ?? o.selector ?? {});
      if (o.inputs !== undefined && (!o.inputs || typeof o.inputs !== 'object' || Array.isArray(o.inputs))) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `override ${idx} inputs must be an object`);
      }
      return {
        match,
        ...(typeof o.toolId === 'string' && o.toolId.trim() ? { toolId: o.toolId.trim() } : {}),
        ...(typeof o.format === 'string' && o.format.trim() ? { format: o.format.trim().toLowerCase() } : {}),
        ...(o.inputs ? { inputs: structuredClone(o.inputs) as Record<string, unknown> } : {}),
        ...(typeof o.watermark === 'boolean' ? { watermark: o.watermark } : {}),
        ...(o.targetAt !== undefined ? { targetAt: parseIsoTimestamp(o.targetAt, `overrides[${idx}].targetAt`) } : {}),
        ...(o.publishAt !== undefined ? { publishAt: parseIsoTimestamp(o.publishAt, `overrides[${idx}].publishAt`) } : {}),
      };
    });
  }

  const bind = raw.bind !== undefined ? parseBindingSpec(raw.bind) : undefined;
  const bindings = Array.isArray(raw.bindings) ? raw.bindings.map(parseBindingSpec) : undefined;
  const cmpBrief = parseCmpBriefRef(raw.cmpBrief);
  const milestones = parseMilestones(raw.milestones);

  if (raw.inputs !== undefined && (!raw.inputs || typeof raw.inputs !== 'object' || Array.isArray(raw.inputs))) {
    throw new CampaignHttpError(400, 'INVALID_INPUT', 'inputs must be an object');
  }

  return {
    schema: 'lolly/campaign-v1',
    ...(typeof raw.toolId === 'string' && raw.toolId.trim() ? { toolId: raw.toolId.trim() } : {}),
    ...(typeof raw.format === 'string' && raw.format.trim() ? { format: raw.format.trim().toLowerCase() } : {}),
    ...(raw.inputs ? { inputs: structuredClone(raw.inputs) as Record<string, unknown> } : {}),
    ...(typeof raw.watermark === 'boolean' ? { watermark: raw.watermark } : {}),
    ...(axes ? { axes } : {}),
    ...(overrides ? { overrides } : {}),
    ...(cells ? { cells } : {}),
    ...(bind ? { bind } : {}),
    ...(bindings ? { bindings } : {}),
    ...(cmpBrief ? { cmpBrief } : {}),
    ...(typeof raw.approvalChain === 'string' && raw.approvalChain.trim() ? { approvalChain: raw.approvalChain.trim() } : {}),
    ...(milestones ? { milestones } : {}),
  };
}

function expandCartesianAxes(axes: Record<string, string[]>): Array<Record<string, string>> {
  const keys = Object.keys(axes).sort();
  let acc: Array<Record<string, string>> = [{}];
  for (const key of keys) {
    const next: Array<Record<string, string>> = [];
    for (const prefix of acc) {
      for (const val of axes[key]!) {
        next.push({ ...prefix, [key]: val });
      }
    }
    acc = next;
  }
  return acc;
}

function coordinatesMatch(coords: Record<string, string>, selector: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(selector)) {
    if (coords[k] !== v) return false;
  }
  return true;
}

function campaignWire(
  campaign: CampaignRecord,
  extra?: {
    editions?: CampaignEditionRecord[];
    latestCells?: Array<Record<string, unknown>>;
    sliceApprovals?: CampaignSliceApprovalRecord[];
  },
): Record<string, unknown> {
  return {
    id: campaign.id,
    name: campaign.name,
    description: campaign.description ?? null,
    slug: campaign.slug ?? null,
    calendarRev: campaign.calendarRev,
    latestEdition: campaign.latestEdition,
    spec: campaign.spec,
    targetAt: campaign.targetAt ?? null,
    publishAt: campaign.publishAt ?? null,
    createdBy: campaign.createdBy,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
    ...(extra?.editions ? { editions: extra.editions.map((e) => editionSummaryWire(e)) } : {}),
    ...(extra?.latestCells ? { cells: extra.latestCells } : {}),
    ...(extra?.sliceApprovals ? { sliceApprovals: extra.sliceApprovals } : {}),
  };
}

function editionSummaryWire(edition: CampaignEditionRecord): Record<string, unknown> {
  return {
    id: edition.id,
    campaignId: edition.campaignId,
    editionNumber: edition.editionNumber,
    parentEditionId: edition.parentEditionId ?? null,
    label: edition.label ?? null,
    sourceSnapshots: edition.sourceSnapshots,
    cmpBrief: edition.cmpBrief ?? null,
    targetAt: edition.targetAt ?? null,
    publishAt: edition.publishAt ?? null,
    createdBy: edition.createdBy,
    createdAt: edition.createdAt,
  };
}

function cellWire(cell: CampaignCellRecord, render?: RenderRecord | null): Record<string, unknown> {
  return {
    id: cell.id,
    cellKey: cell.cellKey,
    coordinates: cell.coordinates,
    toolId: cell.toolId,
    format: cell.format,
    resolvedInputs: cell.resolvedInputs,
    bindingRowDigest: cell.bindingRowDigest ?? null,
    bindingSourceId: cell.bindingSourceId ?? null,
    bindingRecordKey: cell.bindingRecordKey ?? null,
    watermark: cell.watermark,
    dependencyHash: cell.dependencyHash,
    renderId: cell.renderId ?? null,
    reusedFromEditionId: cell.reusedFromEditionId ?? null,
    reused: Boolean(cell.reusedFromEditionId),
    targetAt: cell.targetAt ?? null,
    publishAt: cell.publishAt ?? null,
    ...(render ? { render: renderWire(render) } : {}),
  };
}

export function registerCampaignRoutes(
  router: Pick<ReturnType<typeof createRouter>, 'add'>,
  deps: CampaignRoutesDeps,
): CampaignService {
  const nowDate = () => (deps.now ? deps.now() : new Date());
  const nowIso = () => nowDate().toISOString();

  const requireCaller = async (req: IncomingMessage, res: ServerResponse): Promise<CampaignCaller | null> => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      sendError(res, 401, 'UNAUTHORIZED', 'an authenticated user or service token is required');
      return null;
    }
    return caller;
  };

  const canSeeCampaign = (caller: CampaignCaller, campaign: CampaignRecord): boolean => {
    if (campaign.principal === caller.principal) return true;
    return caller.user.role === 'owner' || caller.user.role === 'admin' || caller.user.role === 'approver';
  };

  const loadVisibleCampaign = async (caller: CampaignCaller, id: string, res: ServerResponse): Promise<CampaignRecord | null> => {
    const campaign = await deps.store.getCampaign(id);
    if (!campaign || !canSeeCampaign(caller, campaign)) {
      sendError(res, 404, 'NOT_FOUND', 'campaign not found');
      return null;
    }
    return campaign;
  };

  const filterAutoInputs = async (
    toolId: string,
    autoFields: Record<string, unknown>,
    explicitInputs: Record<string, unknown>,
    groups: string[],
  ): Promise<Record<string, unknown>> => {
    if (!Object.keys(autoFields).length) return { ...explicitInputs };
    const allowed = deps.declaredToolInputIds ? await deps.declaredToolInputIds(toolId, groups) : null;
    if (!allowed) return { ...autoFields, ...explicitInputs };
    const filtered: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(autoFields)) {
      if (allowed.has(k)) filtered[k] = v;
    }
    return { ...filtered, ...explicitInputs };
  };

  const createEditionForCaller = async (
    caller: CampaignCaller,
    campaignId: string,
    rawBody: Record<string, unknown>,
    idempotencyKey?: string,
  ) => {
    const campaign = await deps.store.getCampaign(campaignId);
    if (!campaign || (campaign.principal !== caller.principal && caller.user.role !== 'owner' && caller.user.role !== 'admin')) {
      throw new CampaignHttpError(404, 'NOT_FOUND', 'campaign not found');
    }
    if (idempotencyKey) {
      const existing = await deps.store.findCampaignEditionByIdempotency(campaign.id, idempotencyKey);
      if (existing) {
        const cells = await deps.store.listCampaignCells(existing.id);
        const sliceApprovals = await deps.store.listCampaignSliceApprovals(existing.id);
        return { campaign, edition: existing, cells, sliceApprovals, reusedIdempotency: true };
      }
    }

    const overlaySpec = parseCampaignSpec(rawBody);
    const mergedSpec: CampaignSpec = {
      ...campaign.spec,
      ...overlaySpec,
      inputs: { ...(campaign.spec.inputs ?? {}), ...(overlaySpec.inputs ?? {}) },
      ...(overlaySpec.cells ? { cells: overlaySpec.cells } : {}),
      ...(overlaySpec.axes ? { axes: overlaySpec.axes } : {}),
      ...(overlaySpec.overrides ? { overrides: overlaySpec.overrides } : {}),
      ...(overlaySpec.bind ? { bind: overlaySpec.bind } : {}),
      ...(overlaySpec.bindings ? { bindings: overlaySpec.bindings } : {}),
      ...(overlaySpec.cmpBrief ? { cmpBrief: overlaySpec.cmpBrief } : {}),
    };

    const at = nowIso();
    const label = typeof rawBody.label === 'string' && rawBody.label.trim() ? rawBody.label.trim().slice(0, 200) : undefined;
    let targetAt = parseIsoTimestamp(rawBody.targetAt, 'targetAt') ?? campaign.targetAt;
    let publishAt = parseIsoTimestamp(rawBody.publishAt, 'publishAt') ?? campaign.publishAt;

    let cmpBrief: CmpBriefSnapshot | undefined;
    if (mergedSpec.cmpBrief) {
      if (!deps.readCmpBrief) {
        throw new CampaignHttpError(400, 'CMP_BRIEF_UNAVAILABLE', 'Optimizely CMP brief ingestion is not configured');
      }
      try {
        cmpBrief = await deps.readCmpBrief(mergedSpec.cmpBrief, caller.groups);
      } catch (err) {
        throw new CampaignHttpError(502, 'CMP_BRIEF_FAILED', (err as Error).message);
      }
      if (!targetAt && cmpBrief.targetAt) targetAt = cmpBrief.targetAt;
      if (!publishAt && cmpBrief.publishAt) publishAt = cmpBrief.publishAt;
    }

    const sourceSnapshots: DataBindingSnapshot[] = [];
    const activeBindings: CampaignBindingSpec[] = overlaySpec.bindings
      ?? (overlaySpec.bind ? [overlaySpec.bind] : undefined)
      ?? (overlaySpec.cells || overlaySpec.axes ? [] : (mergedSpec.bindings ?? (mergedSpec.bind ? [mergedSpec.bind] : [])));

    interface DraftCell {
      cellKey: string;
      coordinates: Record<string, string>;
      toolId: string;
      format: string;
      resolvedInputs: Record<string, unknown>;
      bindingRowDigest?: string;
      bindingSourceId?: string;
      bindingRecordKey?: string;
      watermark: boolean;
      targetAt?: string;
      publishAt?: string;
    }

    const drafts: DraftCell[] = [];
    const defaultToolId = mergedSpec.toolId;
    const defaultFormat = mergedSpec.format ?? 'svg';
    const defaultWatermark = mergedSpec.watermark === true;
    const baseExplicitInputs = mergedSpec.inputs ?? {};
    const cmpFields = cmpBrief?.fields ?? {};

    if (activeBindings.length > 0) {
      const resolver = deps.bindingResolverFor(caller.groups);
      for (const bindSpec of activeBindings) {
        let resolved;
        try {
          resolved = await resolveBindingWithSnapshot(bindSpec, resolver);
        } catch (err) {
          throw new CampaignHttpError(400, 'DATA_BINDING_ERROR', (err as Error).message);
        }
        sourceSnapshots.push(resolved.snapshot);
        const parsedRef = parseHostedProviderRef(bindSpec.source);
        const sourceId = parsedRef && (parsedRef.provider === 'sheets' || parsedRef.provider === 'airtable')
          ? `${parsedRef.provider}://${parsedRef.scope}/${parsedRef.path}`
          : undefined;

        for (let idx = 0; idx < resolved.rows.length; idx++) {
          const row = resolved.rows[idx]!;
          const recordKey = typeof row._recordId === 'string'
            ? row._recordId
            : typeof row._rowNumber === 'number'
              ? String(row._rowNumber)
              : undefined;
          const cleanRow = Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('_')));
          const rowDigest = sha256Hex(canonicalJson(cleanRow));

          const coordFields = bindSpec.coordinateFields ?? ['locale', 'channel', 'market', 'variant'].filter((f) => typeof cleanRow[f] === 'string' && String(cleanRow[f]).trim() !== '');
          const coords: Record<string, string> = {};
          for (const cf of coordFields) {
            const val = cleanRow[cf];
            if (typeof val === 'string' && val.trim() && !/[&=\r\n]/.test(val)) {
              coords[cf] = val.trim();
            }
          }

          const explicitKey = bindSpec.keyField && cleanRow[bindSpec.keyField] !== undefined
            ? String(cleanRow[bindSpec.keyField]).trim()
            : Object.keys(coords).length > 0
              ? undefined
              : `row-${idx + 1}`;
          const cellKey = formatCellKey(coords, explicitKey);
          const cellToolId = (bindSpec.toolField && typeof cleanRow[bindSpec.toolField] === 'string'
            ? String(cleanRow[bindSpec.toolField]).trim()
            : defaultToolId) ?? '';
          const cellFormat = (bindSpec.formatField && typeof cleanRow[bindSpec.formatField] === 'string'
            ? String(cleanRow[bindSpec.formatField]).trim().toLowerCase()
            : defaultFormat);
          if (!cellToolId) {
            throw new CampaignHttpError(400, 'INVALID_INPUT', `bound row ${idx} has no toolId`);
          }

          const rowCandidateInputs = { ...cmpFields, ...cleanRow };
          for (const cf of bindSpec.coordinateFields ?? []) delete rowCandidateInputs[cf];
          if (bindSpec.keyField) delete rowCandidateInputs[bindSpec.keyField];
          if (bindSpec.toolField) delete rowCandidateInputs[bindSpec.toolField];
          if (bindSpec.formatField) delete rowCandidateInputs[bindSpec.formatField];

          let extraOverrideInputs: Record<string, unknown> = {};
          let cellWatermark = defaultWatermark;
          let cellTargetAt: string | undefined;
          let cellPublishAt: string | undefined;
          for (const ov of mergedSpec.overrides ?? []) {
            if (coordinatesMatch(coords, ov.match)) {
              if (ov.inputs) extraOverrideInputs = { ...extraOverrideInputs, ...ov.inputs };
              if (ov.watermark !== undefined) cellWatermark = ov.watermark;
              if (ov.targetAt !== undefined) cellTargetAt = ov.targetAt;
              if (ov.publishAt !== undefined) cellPublishAt = ov.publishAt;
            }
          }

          const resolvedInputs = await filterAutoInputs(
            cellToolId,
            rowCandidateInputs,
            { ...baseExplicitInputs, ...extraOverrideInputs },
            caller.groups,
          );

          drafts.push({
            cellKey,
            coordinates: coords,
            toolId: cellToolId,
            format: cellFormat,
            resolvedInputs,
            bindingRowDigest: rowDigest,
            ...(sourceId ? { bindingSourceId: sourceId } : {}),
            ...(recordKey ? { bindingRecordKey: recordKey } : {}),
            watermark: cellWatermark,
            ...(cellTargetAt ? { targetAt: cellTargetAt } : {}),
            ...(cellPublishAt ? { publishAt: cellPublishAt } : {}),
          });
        }
      }
    } else if (mergedSpec.cells && mergedSpec.cells.length > 0) {
      for (let idx = 0; idx < mergedSpec.cells.length; idx++) {
        const seed = mergedSpec.cells[idx]!;
        const coords = seed.coordinates ?? {};
        const cellKey = formatCellKey(coords, seed.cellKey ?? seed.key ?? (Object.keys(coords).length ? undefined : `cell-${idx + 1}`));
        const cellToolId = seed.toolId ?? defaultToolId ?? '';
        const cellFormat = seed.format ?? defaultFormat;
        if (!cellToolId) throw new CampaignHttpError(400, 'INVALID_INPUT', `cell ${cellKey} requires toolId`);
        const resolvedInputs = await filterAutoInputs(
          cellToolId,
          cmpFields,
          { ...baseExplicitInputs, ...(seed.inputs ?? {}) },
          caller.groups,
        );
        drafts.push({
          cellKey,
          coordinates: coords,
          toolId: cellToolId,
          format: cellFormat,
          resolvedInputs,
          watermark: seed.watermark ?? defaultWatermark,
          ...(seed.targetAt ? { targetAt: seed.targetAt } : {}),
          ...(seed.publishAt ? { publishAt: seed.publishAt } : {}),
        });
      }
    } else if (mergedSpec.axes && Object.keys(mergedSpec.axes).length > 0) {
      for (const coords of expandCartesianAxes(mergedSpec.axes)) {
        let cellToolId = defaultToolId ?? '';
        let cellFormat = defaultFormat;
        let cellWatermark = defaultWatermark;
        let cellTargetAt: string | undefined;
        let cellPublishAt: string | undefined;
        let cellOverrideInputs: Record<string, unknown> = {};
        for (const ov of mergedSpec.overrides ?? []) {
          if (coordinatesMatch(coords, ov.match)) {
            if (ov.toolId) cellToolId = ov.toolId;
            if (ov.format) cellFormat = ov.format;
            if (ov.watermark !== undefined) cellWatermark = ov.watermark;
            if (ov.targetAt !== undefined) cellTargetAt = ov.targetAt;
            if (ov.publishAt !== undefined) cellPublishAt = ov.publishAt;
            if (ov.inputs) cellOverrideInputs = { ...cellOverrideInputs, ...ov.inputs };
          }
        }
        if (!cellToolId) throw new CampaignHttpError(400, 'INVALID_INPUT', 'campaign axes require a default or overridden toolId');
        const resolvedInputs = await filterAutoInputs(
          cellToolId,
          cmpFields,
          { ...baseExplicitInputs, ...cellOverrideInputs },
          caller.groups,
        );
        drafts.push({
          cellKey: formatCellKey(coords),
          coordinates: coords,
          toolId: cellToolId,
          format: cellFormat,
          resolvedInputs,
          watermark: cellWatermark,
          ...(cellTargetAt ? { targetAt: cellTargetAt } : {}),
          ...(cellPublishAt ? { publishAt: cellPublishAt } : {}),
        });
      }
    } else if (defaultToolId) {
      const resolvedInputs = await filterAutoInputs(defaultToolId, cmpFields, baseExplicitInputs, caller.groups);
      drafts.push({
        cellKey: 'default',
        coordinates: {},
        toolId: defaultToolId,
        format: defaultFormat,
        resolvedInputs,
        watermark: defaultWatermark,
      });
    } else {
      throw new CampaignHttpError(400, 'INVALID_INPUT', 'edition requires cells, axes, bind, or a default toolId');
    }

    if (!drafts.length || drafts.length > MAX_CAMPAIGN_CELLS) {
      throw new CampaignHttpError(400, 'INVALID_INPUT', `edition must expand to 1..${MAX_CAMPAIGN_CELLS} cells`);
    }
    const seenCellKeys = new Set<string>();
    for (const d of drafts) {
      if (!CELL_KEY_SAFE.test(d.cellKey)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `invalid cellKey: ${d.cellKey}`);
      }
      if (seenCellKeys.has(d.cellKey)) {
        throw new CampaignHttpError(400, 'INVALID_INPUT', `duplicate cellKey in edition: ${d.cellKey}`);
      }
      seenCellKeys.add(d.cellKey);
    }

    const priorEditions = await deps.store.listCampaignEditions(campaign.id);
    const parentEditionIdReq = typeof rawBody.parentEditionId === 'string' && rawBody.parentEditionId.trim()
      ? rawBody.parentEditionId.trim()
      : undefined;
    const priorEdition = parentEditionIdReq
      ? priorEditions.find((e) => e.id === parentEditionIdReq) ?? null
      : priorEditions[0] ?? null;

    const priorCells = priorEdition ? await deps.store.listCampaignCells(priorEdition.id) : [];
    const priorCellsByKey = new Map(priorCells.map((c) => [c.cellKey, c]));
    const priorSliceApprovals = priorEdition ? await deps.store.listCampaignSliceApprovals(priorEdition.id) : [];

    const editionNumber = campaign.latestEdition + 1;
    const editionId = `ced_${randomId(12)}`;

    const builtCells: CampaignCellRecord[] = [];
    for (const draft of drafts) {
      const dependencyHash = computeCellDependencyHash({
        toolId: draft.toolId,
        format: draft.format,
        resolvedInputs: draft.resolvedInputs,
        bindingRowDigest: draft.bindingRowDigest ?? null,
        watermark: draft.watermark,
      });

      const reuse = priorEdition
        ? await planCellReuse(
            { cellKey: draft.cellKey, dependencyHash },
            priorCellsByKey,
            (renderId) => deps.store.getRender(renderId, campaign.principal),
          )
        : { reused: false };

      let renderId = reuse.renderId;
      let reusedFromEditionId = reuse.reusedFromEditionId;

      if (!reuse.reused) {
        let renderSpec: RenderSpec;
        try {
          renderSpec = parseRenderSpec({
            toolId: draft.toolId,
            format: draft.format,
            inputs: draft.resolvedInputs,
          });
        } catch (err) {
          if (err instanceof RenderResourceError) {
            throw new CampaignHttpError(err.status, err.code, `cell ${draft.cellKey}: ${err.message}`, err.detail);
          }
          throw err;
        }
        try {
          const submitted = await deps.durableRenders.submit(campaign.principal, renderSpec);
          renderId = submitted.record.id;
          reusedFromEditionId = undefined;
        } catch (err) {
          if (err instanceof RenderResourceError) {
            throw new CampaignHttpError(err.status, err.code, `cell ${draft.cellKey}: ${err.message}`, err.detail);
          }
          throw err;
        }
      }

      builtCells.push({
        id: `ccl_${randomId(12)}`,
        campaignId: campaign.id,
        editionId,
        cellKey: draft.cellKey,
        coordinates: draft.coordinates,
        toolId: draft.toolId,
        format: draft.format,
        resolvedInputs: draft.resolvedInputs,
        ...(draft.bindingRowDigest ? { bindingRowDigest: draft.bindingRowDigest } : {}),
        ...(draft.bindingSourceId ? { bindingSourceId: draft.bindingSourceId } : {}),
        ...(draft.bindingRecordKey ? { bindingRecordKey: draft.bindingRecordKey } : {}),
        watermark: draft.watermark,
        dependencyHash,
        ...(renderId ? { renderId } : {}),
        ...(reusedFromEditionId ? { reusedFromEditionId } : {}),
        ...(draft.targetAt ? { targetAt: draft.targetAt } : {}),
        ...(draft.publishAt ? { publishAt: draft.publishAt } : {}),
        createdAt: at,
      });
    }

    const carriedSliceApprovals = priorSliceApprovals.length
      ? carryForwardSliceApprovals({
          priorApprovals: priorSliceApprovals,
          nextCells: builtCells,
          campaignId: campaign.id,
          nextEditionId: editionId,
          now: at,
        })
      : [];

    const nextCampaign: CampaignRecord = {
      ...campaign,
      latestEdition: editionNumber,
      spec: mergedSpec,
      ...(targetAt ? { targetAt } : {}),
      ...(publishAt ? { publishAt } : {}),
      updatedAt: at,
    };

    const nextEdition: CampaignEditionRecord = {
      id: editionId,
      campaignId: campaign.id,
      principal: campaign.principal,
      editionNumber,
      ...(priorEdition ? { parentEditionId: priorEdition.id } : {}),
      ...(label ? { label } : {}),
      spec: mergedSpec,
      sourceSnapshots,
      ...(cmpBrief ? { cmpBrief } : {}),
      ...(targetAt ? { targetAt } : {}),
      ...(publishAt ? { publishAt } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      createdBy: caller.user.id,
      createdAt: at,
    };

    const committed = await deps.store.commitCampaignEdition({
      campaign: nextCampaign,
      edition: nextEdition,
      cells: builtCells,
      sliceApprovals: carriedSliceApprovals,
    });

    if (!committed.reusedIdempotency) {
      await deps.audit(caller.principal, 'campaign.edition.created', `campaign:${campaign.id}`, {
        editionId,
        editionNumber,
        cells: builtCells.length,
        reusedCells: builtCells.filter((c) => Boolean(c.reusedFromEditionId)).length,
        queuedCells: builtCells.filter((c) => !c.reusedFromEditionId).length,
      });
    }

    const finalCells = committed.reusedIdempotency
      ? await deps.store.listCampaignCells(committed.edition.id)
      : builtCells;
    const finalApprovals = committed.reusedIdempotency
      ? await deps.store.listCampaignSliceApprovals(committed.edition.id)
      : carriedSliceApprovals;

    return {
      campaign: nextCampaign,
      edition: committed.edition,
      cells: finalCells,
      sliceApprovals: finalApprovals,
      reusedIdempotency: committed.reusedIdempotency,
    };
  };

  const hydrateCells = async (cells: readonly CampaignCellRecord[], principal: string) => {
    const out: Array<Record<string, unknown>> = [];
    for (const c of cells) {
      const render = c.renderId ? await deps.store.getRender(c.renderId, principal) : null;
      out.push(cellWire(c, render));
    }
    return out;
  };

  const settleSliceApproval = async (approval: Approval, actorId: string): Promise<boolean> => {
    if (approval.subjectType !== 'campaign-slice') return false;
    const slice = await deps.store.findCampaignSliceApprovalByApprovalId(approval.id);
    if (!slice) return true;
    const at = nowIso();
    const nextState: CampaignSliceApprovalRecord['state'] = approval.state === 'approved'
      ? 'approved'
      : approval.state === 'withdrawn'
        ? 'withdrawn'
        : approval.state === 'rejected'
          ? 'rejected'
          : 'pending';
    const currentCells = await deps.store.listCampaignCells(slice.editionId);
    const matched = matchSliceCells(currentCells, slice.selector);
    const currentDigest = computeSliceDigest(matched);
    const finalState = nextState === 'approved' && (matched.length === 0 || currentDigest !== slice.cellsDigest)
      ? 'stale'
      : nextState;
    await deps.store.putCampaignSliceApproval({
      ...slice,
      state: finalState,
      ...(isTerminal(approval.state) ? { decidedBy: actorId } : {}),
      updatedAt: at,
    });
    return true;
  };

  router.add('POST', '/api/v1/campaigns', async (req, res) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
      if (!name) return sendError(res, 400, 'INVALID_INPUT', 'campaign name is required');
      const description = typeof body.description === 'string' && body.description.trim()
        ? body.description.trim().slice(0, 2000)
        : undefined;
      const slug = typeof body.slug === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(body.slug.trim())
        ? body.slug.trim()
        : undefined;
      const targetAt = parseIsoTimestamp(body.targetAt, 'targetAt');
      const publishAt = parseIsoTimestamp(body.publishAt, 'publishAt');
      const specRaw = body.spec && typeof body.spec === 'object' && !Array.isArray(body.spec)
        ? (body.spec as Record<string, unknown>)
        : body;
      const spec = parseCampaignSpec(specRaw);
      const at = nowIso();
      const campaign: CampaignRecord = {
        id: `cmp_${randomId(12)}`,
        principal: caller.principal,
        name,
        ...(description ? { description } : {}),
        ...(slug ? { slug } : {}),
        calendarRev: 1,
        latestEdition: 0,
        spec,
        ...(targetAt ? { targetAt } : {}),
        ...(publishAt ? { publishAt } : {}),
        createdBy: caller.user.id,
        createdAt: at,
        updatedAt: at,
      };
      await deps.store.putCampaign(campaign);
      await deps.audit(caller.principal, 'campaign.created', `campaign:${campaign.id}`, {
        campaignId: campaign.id,
        slug: campaign.slug ?? null,
      });
      sendJson(res, 201, { campaign: campaignWire(campaign) }, {
        location: `/api/v1/campaigns/${campaign.id}`,
        'cache-control': 'private, no-store',
      });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('GET', '/api/v1/campaigns', async (req, res) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const isAdmin = caller.user.role === 'owner' || caller.user.role === 'admin';
    const list = await deps.store.listCampaigns(isAdmin ? undefined : caller.principal);
    sendJson(res, 200, { campaigns: list.map((c) => campaignWire(c)) });
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/campaigns/:id', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
    if (!campaign) return;
    const editions = await deps.store.listCampaignEditions(campaign.id);
    const latest = editions[0] ?? null;
    const latestCells = latest ? await hydrateCells(await deps.store.listCampaignCells(latest.id), campaign.principal) : [];
    const sliceApprovals = latest ? await deps.store.listCampaignSliceApprovals(latest.id) : [];
    sendJson(res, 200, {
      campaign: campaignWire(campaign, { editions, latestCells, sliceApprovals }),
    });
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/campaigns/:id/editions', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const body = ((await readJson(req, JSON_BODY_DEFAULT_BYTES)) ?? {}) as Record<string, unknown>;
      if (typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const rawKey = req.headers['idempotency-key'];
      if (Array.isArray(rawKey)) return sendError(res, 400, 'INVALID_INPUT', 'one Idempotency-Key required');
      const idempotencyKey = rawKey?.trim() || undefined;
      if (idempotencyKey && idempotencyKey.length > 200) {
        return sendError(res, 400, 'INVALID_INPUT', 'Idempotency-Key must be at most 200 characters');
      }
      const created = await createEditionForCaller(caller, ctx.params.id!, body, idempotencyKey);
      const hydratedCells = await hydrateCells(created.cells, created.campaign.principal);
      const reusedCells = created.cells.filter((c) => Boolean(c.reusedFromEditionId)).length;
      const queuedRenders = created.cells.length - reusedCells;
      sendJson(res, created.reusedIdempotency ? 200 : 202, {
        edition: {
          ...editionSummaryWire(created.edition),
          reusedCells,
          queuedRenders,
          cells: hydratedCells,
          sliceApprovals: created.sliceApprovals,
        },
        reusedCells,
        queuedRenders,
        cells: hydratedCells,
        sliceApprovals: created.sliceApprovals,
      }, {
        location: `/api/v1/campaigns/${created.campaign.id}/editions/${created.edition.id}`,
        'cache-control': 'private, no-store',
      });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('GET', '/api/v1/campaigns/:id/editions/:editionId', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
    if (!campaign) return;
    const edition = await deps.store.getCampaignEdition(campaign.id, ctx.params.editionId!);
    if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');
    const cells = await hydrateCells(await deps.store.listCampaignCells(edition.id), campaign.principal);
    const sliceApprovals = await deps.store.listCampaignSliceApprovals(edition.id);
    sendJson(res, 200, {
      edition: {
        ...editionSummaryWire(edition),
        cells,
        sliceApprovals,
      },
      cells,
      sliceApprovals,
    });
  }, { delivery: 'person-private' });

  router.add('GET', '/api/v1/campaigns/:id/diff', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
    if (!campaign) return;
    const fromParam = ctx.url.searchParams.get('from')?.trim();
    const toParam = ctx.url.searchParams.get('to')?.trim();
    if (!fromParam || !toParam) {
      return sendError(res, 400, 'INVALID_INPUT', 'both ?from=<editionA>&to=<editionB> query parameters are required');
    }
    const [editionA, editionB] = await Promise.all([
      deps.store.getCampaignEdition(campaign.id, fromParam),
      deps.store.getCampaignEdition(campaign.id, toParam),
    ]);
    if (!editionA || !editionB) {
      return sendError(res, 404, 'NOT_FOUND', 'one or both editions were not found on this campaign');
    }
    const diff = await diffCampaignEditions(editionA, editionB, { store: deps.store, blobs: deps.blobs });
    sendJson(res, 200, diff);
  }, { delivery: 'person-private' });

  router.add('POST', '/api/v1/campaigns/:id/slices/approve', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
      if (!campaign) return;
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }

      let selector: Record<string, string>;
      try {
        selector = normalizeSliceSelector(body.selector ?? {});
      } catch (err) {
        return sendError(res, 400, 'INVALID_INPUT', (err as Error).message);
      }

      const editionRef = body.editionId !== undefined
        ? (typeof body.editionId === 'number' || typeof body.editionId === 'string' ? body.editionId : '')
        : campaign.latestEdition;
      if (!editionRef) return sendError(res, 409, 'NO_EDITION', 'campaign has no editions to approve');
      const edition = await deps.store.getCampaignEdition(campaign.id, editionRef);
      if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');

      const cells = await deps.store.listCampaignCells(edition.id);
      const matched = matchSliceCells(cells, selector);
      if (!matched.length) {
        return sendError(res, 422, 'EMPTY_SLICE', 'no cells in this edition match the slice selector');
      }

      const sliceKey = formatSliceKey(selector);
      const cellsDigest = computeSliceDigest(matched);
      const targetAt = parseIsoTimestamp(body.targetAt, 'targetAt');
      const comment = typeof body.comment === 'string' && body.comment.trim() ? body.comment.trim().slice(0, 1000) : undefined;
      const chainId = typeof body.chainId === 'string' && body.chainId.trim() ? body.chainId.trim() : undefined;
      const at = nowIso();
      const existing = await deps.store.getCampaignSliceApproval(edition.id, sliceKey);

      if (existing?.state === 'pending' && existing.approvalId && !caller.user.id.startsWith('svc_')) {
        const storedApproval = await deps.store.getApproval(existing.approvalId);
        if (storedApproval && !isTerminal(storedApproval.state)) {
          let nextApproval: Approval;
          try {
            nextApproval = applyAction(
              storedApproval,
              { id: caller.user.id, groups: caller.groups },
              'approve',
              comment,
              at,
            );
          } catch (err) {
            const code = (err as { code?: string }).code ?? 'FORBIDDEN';
            return sendError(res, code === 'TERMINAL' ? 409 : 403, code, (err as Error).message);
          }
          const replaced = await replaceApproval(deps.store, storedApproval, nextApproval);
          if (!replaced) return sendError(res, 409, APPROVAL_CHANGED, APPROVAL_CHANGED_MESSAGE);
          const nextSlice: CampaignSliceApprovalRecord = {
            ...existing,
            cellsDigest,
            cellKeys: matched.map((c) => c.cellKey),
            state: replaced.state === 'approved' ? 'approved' : 'pending',
            ...(replaced.state === 'approved' ? { decidedBy: caller.user.id } : {}),
            ...(comment ? { comment } : {}),
            ...(targetAt ? { targetAt } : {}),
            updatedAt: at,
          };
          await deps.store.putCampaignSliceApproval(nextSlice);
          await deps.audit(caller.principal, 'campaign.slice.approved', `campaign:${campaign.id}`, {
            editionId: edition.id,
            sliceKey,
            cellsDigest,
            state: nextSlice.state,
            approvalId: replaced.id,
          });
          return sendJson(res, 200, { sliceApproval: nextSlice, approvalId: replaced.id });
        }
      }

      if (chainId || caller.user.id.startsWith('svc_')) {
        const effectiveChainId = chainId ?? campaign.spec.approvalChain;
        if (!effectiveChainId) {
          return sendError(res, 403, 'HUMAN_APPROVER_REQUIRED', 'a service token may request slice review on a configured chainId, not sign off directly');
        }
        const chain: Chain | null = await deps.store.getChain(effectiveChainId);
        if (!chain) return sendError(res, 404, 'CHAIN_NOT_FOUND', `no approval chain named ${effectiveChainId}`);
        const approvalId = `apr_${randomId(8)}`;
        const approval = createApproval({
          id: approvalId,
          subjectType: 'campaign-slice',
          subjectRef: `${campaign.id}:${edition.id}:${sliceKey}`,
          title: `Approve slice ${sliceKey} on ${campaign.name} (v${edition.editionNumber})`,
          chain,
          nominees: [],
          createdBy: caller.user.id,
          now: at,
        });
        approval.campaignSlice = {
          campaignId: campaign.id,
          editionId: edition.id,
          sliceKey,
          selector,
          cellsDigest,
          cellCount: matched.length,
        };
        await deps.store.putApproval(approval);
        const sliceRecord: CampaignSliceApprovalRecord = {
          id: existing?.id ?? `csa_${randomId(12)}`,
          campaignId: campaign.id,
          editionId: edition.id,
          sliceKey,
          selector,
          cellKeys: matched.map((c) => c.cellKey),
          cellsDigest,
          state: approval.state === 'approved' ? 'approved' : 'pending',
          approvalId,
          ...(comment ? { comment } : {}),
          ...(targetAt ? { targetAt } : {}),
          createdBy: caller.user.id,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        };
        await deps.store.putCampaignSliceApproval(sliceRecord);
        await deps.audit(caller.principal, 'campaign.slice.requested', `campaign:${campaign.id}`, {
          editionId: edition.id,
          sliceKey,
          cellsDigest,
          approvalId,
          chainId: chain.id,
        });
        return sendJson(res, 202, { sliceApproval: sliceRecord, approvalId });
      }

      const grants = await deps.store.listGrants();
      const mayAct = evaluate(
        { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role },
        'approval.act',
        [`campaign:${campaign.id}`, '*'],
        grants,
      );
      if (!mayAct) {
        return sendError(res, 403, 'FORBIDDEN', 'approval.act is required to approve a campaign slice directly');
      }

      const sliceRecord: CampaignSliceApprovalRecord = {
        id: existing?.id ?? `csa_${randomId(12)}`,
        campaignId: campaign.id,
        editionId: edition.id,
        sliceKey,
        selector,
        cellKeys: matched.map((c) => c.cellKey),
        cellsDigest,
        state: 'approved',
        decidedBy: caller.user.id,
        ...(comment ? { comment } : {}),
        ...(targetAt ? { targetAt } : {}),
        createdBy: existing?.createdBy ?? caller.user.id,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      };
      await deps.store.putCampaignSliceApproval(sliceRecord);
      await deps.audit(caller.principal, 'campaign.slice.approved', `campaign:${campaign.id}`, {
        editionId: edition.id,
        sliceKey,
        cellsDigest,
        cellCount: matched.length,
      });
      sendJson(res, 200, { sliceApproval: sliceRecord });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('POST', '/api/v1/campaigns/:id/deliveries', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    try {
      const campaign = await loadVisibleCampaign(caller, ctx.params.id!, res);
      if (!campaign) return;
      const body = (await readJson(req, JSON_BODY_MEDIUM_BYTES)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'JSON object body required');
      }
      const destinationId = typeof body.destinationId === 'string' ? body.destinationId.trim() : '';
      if (!destinationId) return sendError(res, 400, 'INVALID_INPUT', 'destinationId is required');

      const grants = await deps.store.listGrants();
      const destination = deps.destinations.get(destinationId);
      const mayCreate = evaluate(
        { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role },
        'delivery.create',
        [`destination:${destinationId}`, '*'],
        grants,
      );
      if (!mayCreate) return sendError(res, 403, 'FORBIDDEN', 'delivery.create is required');
      if (!destination || !destinationAvailableTo(destination, { userId: caller.user.id, groups: caller.groups, role: caller.user.role as Role }, grants)) {
        return sendError(res, 404, 'NOT_FOUND', 'no such delivery destination');
      }
      if (!deps.destinationSecrets.has(destination.id)) {
        return sendError(res, 503, 'DESTINATION_UNAVAILABLE', 'delivery destination credential is not configured');
      }

      const approvalChain = destination.approvalChain ? await deps.store.getChain(destination.approvalChain) : null;
      if (destination.approvalChain && !approvalChain) {
        return sendError(res, 503, 'APPROVAL_CHAIN_UNAVAILABLE', 'the destination approval chain is not configured');
      }
      if (approvalChain && caller.user.id.startsWith('svc_') && !(await deps.approvalAskingToken?.(req))) {
        return sendError(res, 403, 'HUMAN_APPROVAL_REQUIRED', 'this destination requires approvals.request or a member');
      }

      const editionRef = body.editionId !== undefined
        ? (typeof body.editionId === 'number' || typeof body.editionId === 'string' ? body.editionId : '')
        : campaign.latestEdition;
      if (!editionRef) return sendError(res, 409, 'NO_EDITION', 'campaign has no editions to deliver');
      const edition = await deps.store.getCampaignEdition(campaign.id, editionRef);
      if (!edition) return sendError(res, 404, 'NOT_FOUND', 'campaign edition not found');

      const allCells = await deps.store.listCampaignCells(edition.id);
      const selector = body.selector !== undefined ? normalizeSliceSelector(body.selector) : undefined;
      const cellKeysFilter = Array.isArray(body.cellKeys)
        ? new Set(body.cellKeys.filter((k): k is string => typeof k === 'string'))
        : null;

      const selectedCells = allCells.filter((cell) => {
        if (selector && !cellMatchesSelector(cell, selector)) return false;
        if (cellKeysFilter && !cellKeysFilter.has(cell.cellKey)) return false;
        return true;
      });
      if (!selectedCells.length) {
        return sendError(res, 422, 'NO_MATCHING_CELLS', 'no cells in this edition match the delivery selection');
      }

      const sliceApprovals = await deps.store.listCampaignSliceApprovals(edition.id);
      if (body.requireApprovedSlice === true) {
        const unapproved = selectedCells.find((cell) =>
          !sliceApprovals.some((sa) => sa.state === 'approved' && cellMatchesSelector(cell, sa.selector)));
        if (unapproved) {
          return sendError(res, 409, 'SLICE_APPROVAL_REQUIRED', `cell ${unapproved.cellKey} does not hold a current approved slice`);
        }
      }

      const explicitNotBefore = parseIsoTimestamp(body.deliverNotBefore, 'deliverNotBefore');
      const namePrefix = typeof body.namePrefix === 'string' && body.namePrefix.trim()
        ? body.namePrefix.trim().slice(0, 80)
        : (campaign.slug ?? (campaign.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'campaign'));

      const maxBytes = Math.min(deps.maxDeliveryBytes, destination.maxBytes ?? deps.maxDeliveryBytes);
      const version = destinationVersion(destination);
      const deliveryPrincipal = `user:${caller.user.id}`;
      const at = nowIso();
      const nowMs = Date.parse(at);

      const stagedItems: Array<{ delivery: DeliveryRecord; bytes: Uint8Array; futureScheduled: boolean }> = [];

      for (const cell of selectedCells) {
        if (!cell.renderId) {
          return sendError(res, 409, 'RENDER_NOT_SUCCEEDED', `cell ${cell.cellKey} has no render`);
        }
        const render = await deps.store.getRender(cell.renderId, campaign.principal);
        if (!render || render.state !== 'succeeded' || !render.output) {
          return sendError(res, 409, 'RENDER_NOT_SUCCEEDED', `render for cell ${cell.cellKey} has not succeeded`);
        }
        if (render.output.expiredAt) {
          return sendError(res, 410, 'OUTPUT_EXPIRED', `render output for cell ${cell.cellKey} has expired`);
        }
        const format = render.request.format.toLowerCase();
        if (!destination.formats.includes(format)) {
          return sendError(res, 415, 'FORMAT_NOT_ALLOWED', `${format} is not allowed for destination ${destinationId}`);
        }
        const stored = await deps.blobs.get(render.output.ref);
        if (!stored || !stored.stat.size) {
          return sendError(res, 410, 'OUTPUT_UNAVAILABLE', `retained output for cell ${cell.cellKey} is unavailable`);
        }
        if (stored.stat.size > maxBytes) {
          return sendError(res, 413, 'PAYLOAD_TOO_LARGE', `cell ${cell.cellKey} exceeds the ${maxBytes} byte cap`);
        }
        const buf = await readBlobBody(stored.body, maxBytes);
        const bytes = new Uint8Array(buf);
        const sha256 = sha256Hex(bytes);
        if (bytes.byteLength !== stored.stat.size || sha256 !== render.output.sha256) {
          return sendError(res, 409, 'OUTPUT_INTEGRITY', `cell ${cell.cellKey} output failed integrity verification`);
        }
        const gate = await verifyLollyExport(Buffer.from(bytes), format);
        if (!gate.ok) {
          return sendError(res, 422, 'NOT_LOLLY_EXPORT', gate.detail ?? 'only Lolly exports may be delivered');
        }

        const safeCellLabel = cell.cellKey.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'cell';
        const itemName = selectedCells.length === 1 && typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 200)
          : `${namePrefix}-v${edition.editionNumber}-${safeCellLabel}`.slice(0, 200);
        const mime = deliveryContentType(format);

        const deliverNotBefore = explicitNotBefore;
        const futureScheduled = Boolean(deliverNotBefore && Date.parse(deliverNotBefore) > nowMs);
        const deliveryId = `del_${randomId(16)}`;
        const approvalId = approvalChain ? `apr_${randomId(8)}` : undefined;

        const packetBuilt = buildReleasePacket({
          deliveryId,
          createdAt: at,
          campaign,
          edition,
          cell,
          render,
          name: itemName,
          format,
          contentType: mime,
          size: bytes.byteLength,
          sha256,
          sliceApprovals,
          deliverNotBefore,
        });
        await storeReleasePacket(deps.blobs, packetBuilt);

        const requestHash = sha256Hex(canonicalJson({
          destinationId,
          version,
          name: itemName,
          format,
          contentType: mime,
          size: bytes.byteLength,
          sha256,
          sourceRenderId: render.id,
          campaignId: campaign.id,
          editionId: edition.id,
          packetSha256: packetBuilt.sha256,
          deliverNotBefore: deliverNotBefore ?? null,
        }));

        const delivery: DeliveryRecord = {
          id: deliveryId,
          principal: deliveryPrincipal,
          destinationId,
          destinationVersion: version,
          name: itemName,
          format,
          contentType: mime,
          size: bytes.byteLength,
          sha256,
          requestHash,
          sourceRef: render.output.ref,
          sourceRenderId: render.id,
          state: approvalChain ? 'awaiting-approval' : 'queued',
          attempt: 0,
          ...(approvalId ? { approvalId } : {}),
          createdAt: at,
          updatedAt: at,
          ...(deliverNotBefore ? { deliverNotBefore } : {}),
          packetBlobKey: packetBuilt.blobKey,
          packetSha256: packetBuilt.sha256,
          campaignId: campaign.id,
          editionId: edition.id,
        };

        await deps.store.putDelivery(delivery);
        if (approvalChain && approvalId) {
          const approval = createApproval({
            id: approvalId,
            subjectType: 'delivery',
            subjectRef: deliveryId,
            title: `Deliver ${itemName} to ${destination.label}`,
            chain: approvalChain,
            nominees: [],
            createdBy: caller.user.id,
            now: at,
          });
          await deps.store.putApproval(approval);
          const step = currentStep(approval);
          if (step) {
            const users = await deps.store.listUsers();
            void users.filter((u) => !u.disabledAt && u.id !== caller.user.id && isEligible(step, u.groups));
          }
        }
        await deps.audit(deliveryPrincipal, 'delivery.created', `delivery:${deliveryId}`, {
          destinationId,
          campaignId: campaign.id,
          editionId: edition.id,
          cellKey: cell.cellKey,
          size: bytes.byteLength,
          sha256,
          packetSha256: packetBuilt.sha256,
          deliverNotBefore: deliverNotBefore ?? null,
        });

        stagedItems.push({ delivery, bytes, futureScheduled: Boolean(approvalChain) || futureScheduled });
      }

      const results: DeliveryRecord[] = [];
      for (const item of stagedItems) {
        if (item.futureScheduled) {
          results.push(item.delivery);
        } else {
          const settled = await deps.runDelivery(item.delivery, item.bytes, at);
          results.push(settled);
        }
      }

      const anyQueued = results.some((r) => r.state === 'queued' || r.state === 'awaiting-approval');
      const allFailed = results.every((r) => r.state === 'failed');
      if (allFailed && results.length === 1) {
        return sendError(res, 502, 'DELIVERY_FAILED', results[0]!.error ?? 'delivery failed', {
          delivery: deps.deliveryWire(results[0]!),
        });
      }
      sendJson(res, anyQueued ? 202 : 201, {
        campaignId: campaign.id,
        editionId: edition.id,
        deliveries: results.map((r) => deps.deliveryWire(r)),
      }, { 'cache-control': 'private, no-store' });
    } catch (err) {
      if (err instanceof CampaignHttpError) return sendError(res, err.status, err.code, err.message, err.detail);
      throw err;
    }
  });

  router.add('POST', '/api/v1/campaigns/:id/calendar-token', async (req, res, ctx) => {
    const caller = await requireCaller(req, res);
    if (!caller) return;
    const campaign = await deps.store.getCampaign(ctx.params.id!);
    if (!campaign || (campaign.principal !== caller.principal && caller.user.role !== 'owner' && caller.user.role !== 'admin')) {
      return sendError(res, 404, 'NOT_FOUND', 'campaign not found');
    }
    const body = ((await readJson(req, JSON_BODY_CONTROL_BYTES)) ?? {}) as { ttlDays?: unknown; rotate?: unknown };
    let ttlSec = 90 * 24 * 3600;
    if (body && typeof body === 'object' && body.ttlDays !== undefined) {
      const days = Number(body.ttlDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return sendError(res, 400, 'INVALID_INPUT', 'ttlDays must be an integer from 1 to 365');
      }
      ttlSec = days * 24 * 3600;
    }
    const at = nowIso();
    const shouldRotate = !(body && typeof body === 'object' && body.rotate === false);
    const updated = shouldRotate
      ? (await deps.store.rotateCampaignCalendarRev(campaign.id, undefined, at)) ?? campaign
      : campaign;
    const token = mintCampaignCalendarToken(updated, deps.linkSecret, ttlSec, Date.parse(at));
    await deps.audit(caller.principal, 'campaign.calendar_token.minted', `campaign:${campaign.id}`, {
      calendarRev: updated.calendarRev,
      rotated: shouldRotate,
    });
    const base = deps.baseUrl.replace(/\/+$/, '');
    sendJson(res, 200, {
      campaignId: updated.id,
      calendarRev: updated.calendarRev,
      token,
      url: `${base}/api/v1/campaigns/${encodeURIComponent(updated.id)}/calendar.ics?token=${encodeURIComponent(token)}`,
    }, { 'cache-control': 'private, no-store' });
  });

  router.add('GET', '/api/v1/campaigns/:id/calendar.ics', async (req, res, ctx) => {
    const campaignId = ctx.params.id!;
    const caller = await deps.authenticate(req);
    let campaign: CampaignRecord | null = null;

    if (caller) {
      const found = await deps.store.getCampaign(campaignId);
      if (!found || !canSeeCampaign(caller, found)) {
        return sendError(res, 404, 'NOT_FOUND', 'campaign not found');
      }
      campaign = found;
    } else {
      const token = ctx.url.searchParams.get('token')?.trim() ?? '';
      if (!token) {
        return sendError(res, 401, 'UNAUTHORIZED', 'authentication or a valid calendar token is required');
      }
      const found = await deps.store.getCampaign(campaignId);
      if (!found || !verifyCampaignCalendarToken(token, found, deps.linkVerifySecrets, nowDate().getTime())) {
        return sendError(res, 401, 'UNAUTHORIZED', 'invalid, expired, or revoked calendar token');
      }
      campaign = found;
    }

    const editions = await deps.store.listCampaignEditions(campaign.id);
    const latest = editions[0] ?? null;
    const cells = latest ? await deps.store.listCampaignCells(latest.id) : [];
    const sliceApprovals = latest ? await deps.store.listCampaignSliceApprovals(latest.id) : [];
    const deliveries = await deps.store.listCampaignDeliveries(campaign.id);
    const ics = serializeCampaignIcs({
      campaign,
      editions,
      cells,
      sliceApprovals,
      deliveries,
      generatedAt: nowIso(),
    });
    const bytes = Buffer.from(ics, 'utf8');
    res.writeHead(200, {
      ...INERT_BYTE_HEADERS,
      'content-type': 'text/calendar; charset=utf-8',
      'content-length': String(bytes.byteLength),
      'content-disposition': `inline; filename="${campaign.slug ?? campaign.id}.ics"`,
    });
    res.end(bytes);
  }, { delivery: 'person-private' });

  return {
    createEditionForPrincipal: async (principal, campaignId, rawBody, idempotencyKey) => {
      const caller = await deps.resolveCallerByPrincipal(principal);
      if (!caller) {
        throw new CampaignHttpError(403, 'PRINCIPAL_UNAVAILABLE', 'bound principal is no longer active');
      }
      return createEditionForCaller(caller, campaignId, rawBody, idempotencyKey);
    },
    settleSliceApproval,
  };
}
