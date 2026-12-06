// SPDX-License-Identifier: MPL-2.0
import { mintToken, verifyToken } from '../iam/tokens.ts';
import type { DeliveryRecord } from '../delivery/types.ts';
import type {
  CampaignCellRecord,
  CampaignEditionRecord,
  CampaignRecord,
  CampaignSliceApprovalRecord,
} from './types.ts';

const CRLF = '\r\n';
const DEFAULT_CAL_TOKEN_TTL_SEC = 90 * 24 * 3600;

export interface CampaignCalendarTokenPayload {
  campaignId: string;
  rev: number;
}

export function mintCampaignCalendarToken(
  campaign: Pick<CampaignRecord, 'id' | 'calendarRev'>,
  secret: string,
  ttlSec = DEFAULT_CAL_TOKEN_TTL_SEC,
  nowMs = Date.now(),
): string {
  return mintToken<CampaignCalendarTokenPayload>(
    'lw/campaign-cal',
    { campaignId: campaign.id, rev: campaign.calendarRev },
    secret,
    ttlSec,
    nowMs,
  );
}

export function verifyCampaignCalendarToken(
  token: string,
  campaign: Pick<CampaignRecord, 'id' | 'calendarRev'>,
  secrets: string | readonly string[],
  nowMs = Date.now(),
): boolean {
  const payload = verifyToken<CampaignCalendarTokenPayload>('lw/campaign-cal', token, secrets, nowMs);
  if (!payload) return false;
  return payload.campaignId === campaign.id && payload.rev === campaign.calendarRev;
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

export function formatIcsUtcTimestamp(isoString: string): string {
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms)) throw new Error(`invalid calendar timestamp: ${isoString}`);
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/** Fold one RFC 5545 content line at 75 octets without splitting multi-byte UTF-8 characters. */
export function foldIcsLine(line: string): string {
  const initialBuf = Buffer.from(line, 'utf8');
  if (initialBuf.byteLength <= 75) return line;
  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      limit = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts.join(CRLF);
}

interface CalendarEventSpec {
  uid: string;
  at: string;
  summary: string;
  description: string;
  categories?: string[];
}

function addMinutesIso(isoString: string, minutes: number): string {
  return new Date(Date.parse(isoString) + minutes * 60_000).toISOString();
}

export function serializeCampaignIcs(params: {
  campaign: CampaignRecord;
  editions?: readonly CampaignEditionRecord[];
  cells?: readonly CampaignCellRecord[];
  sliceApprovals?: readonly CampaignSliceApprovalRecord[];
  deliveries?: readonly DeliveryRecord[];
  generatedAt?: string;
}): string {
  const dtstamp = formatIcsUtcTimestamp(params.generatedAt ?? new Date().toISOString());
  const events: CalendarEventSpec[] = [];
  const { campaign } = params;

  if (campaign.targetAt) {
    events.push({
      uid: `${campaign.id}-target@lolly.work`,
      at: campaign.targetAt,
      summary: `[Target] ${campaign.name}`,
      description: `Campaign production target for ${campaign.name} (${campaign.id}).`,
      categories: ['CAMPAIGN', 'TARGET'],
    });
  }
  if (campaign.publishAt) {
    events.push({
      uid: `${campaign.id}-publish@lolly.work`,
      at: campaign.publishAt,
      summary: `[Publish] ${campaign.name}`,
      description: `Campaign scheduled publication for ${campaign.name} (${campaign.id}).`,
      categories: ['CAMPAIGN', 'PUBLISH'],
    });
  }
  for (const milestone of campaign.spec.milestones ?? []) {
    if (!milestone.at) continue;
    events.push({
      uid: `${campaign.id}-milestone-${milestone.id}@lolly.work`,
      at: milestone.at,
      summary: `[Milestone] ${campaign.name}: ${milestone.title}`,
      description: `Campaign milestone "${milestone.title}" for ${campaign.name}.`,
      categories: ['CAMPAIGN', 'MILESTONE'],
    });
  }

  for (const ed of params.editions ?? []) {
    if (ed.targetAt && ed.targetAt !== campaign.targetAt) {
      events.push({
        uid: `${campaign.id}-ed-${ed.editionNumber}-target@lolly.work`,
        at: ed.targetAt,
        summary: `[Edition v${ed.editionNumber} Target] ${campaign.name}`,
        description: `Edition v${ed.editionNumber} (${ed.id}) target deadline.`,
        categories: ['EDITION', 'TARGET'],
      });
    }
    if (ed.publishAt && ed.publishAt !== campaign.publishAt) {
      events.push({
        uid: `${campaign.id}-ed-${ed.editionNumber}-publish@lolly.work`,
        at: ed.publishAt,
        summary: `[Edition v${ed.editionNumber} Publish] ${campaign.name}`,
        description: `Edition v${ed.editionNumber} (${ed.id}) scheduled publication.`,
        categories: ['EDITION', 'PUBLISH'],
      });
    }
  }

  for (const cell of params.cells ?? []) {
    if (cell.targetAt) {
      events.push({
        uid: `${campaign.id}-cell-${cell.id}-target@lolly.work`,
        at: cell.targetAt,
        summary: `[Cell Target] ${campaign.name} (${cell.cellKey})`,
        description: `Target deadline for cell ${cell.cellKey} (${cell.toolId}.${cell.format}).`,
        categories: ['CELL', 'TARGET'],
      });
    }
    if (cell.publishAt) {
      events.push({
        uid: `${campaign.id}-cell-${cell.id}-publish@lolly.work`,
        at: cell.publishAt,
        summary: `[Cell Publish] ${campaign.name} (${cell.cellKey})`,
        description: `Publication window for cell ${cell.cellKey} (${cell.toolId}.${cell.format}).`,
        categories: ['CELL', 'PUBLISH'],
      });
    }
  }

  for (const sa of params.sliceApprovals ?? []) {
    if (sa.targetAt) {
      events.push({
        uid: `${campaign.id}-slice-${sa.id}@lolly.work`,
        at: sa.targetAt,
        summary: `[Slice Review: ${sa.state}] ${campaign.name} (${sa.sliceKey})`,
        description: `Slice approval target for ${sa.sliceKey} (state: ${sa.state}).`,
        categories: ['APPROVAL', 'SLICE'],
      });
    }
  }

  for (const del of params.deliveries ?? []) {
    const when = del.deliverNotBefore ?? del.deliveredAt;
    if (!when) continue;
    events.push({
      uid: `${campaign.id}-delivery-${del.id}@lolly.work`,
      at: when,
      summary: `[Delivery: ${del.state}] ${del.name} -> ${del.destinationId}`,
      description: `Scheduled delivery ${del.id} to ${del.destinationId} (state: ${del.state}).`,
      categories: ['DELIVERY'],
    });
  }

  events.sort((a, b) => a.at.localeCompare(b.at) || a.uid.localeCompare(b.uid));

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Lolly Work//Campaign Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(campaign.name)}`,
  ];

  for (const ev of events) {
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${escapeIcsText(ev.uid)}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`DTSTART:${formatIcsUtcTimestamp(ev.at)}`);
    lines.push(`DTEND:${formatIcsUtcTimestamp(addMinutesIso(ev.at, 30))}`);
    lines.push(`SUMMARY:${escapeIcsText(ev.summary)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    if (ev.categories?.length) {
      lines.push(`CATEGORIES:${ev.categories.map(escapeIcsText).join(',')}`);
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join(CRLF)}${CRLF}`;
}
