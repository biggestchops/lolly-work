// SPDX-License-Identifier: MPL-2.0
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import type { DataSourceDriver, DataSourceWritebackEntry } from './types.ts';

export interface AirtableWritebackOptions {
  statusField?: string;
  urlField?: string;
  sha256Field?: string;
}

export interface AirtableDataSourceOptions {
  baseId: string;
  baseUrl?: string;
  view?: string;
  writeback?: AirtableWritebackOptions;
}

const DEFAULT_BASE_URL = 'https://api.airtable.com';
const MAX_PAGES = 50;
const PATCH_BATCH_SIZE = 10;

export function validateAirtableDataSource(options: AirtableDataSourceOptions): void {
  if (!options || typeof options.baseId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(options.baseId)) {
    throw new Error('airtable data source requires a valid baseId');
  }
  if (options.baseUrl !== undefined) {
    let parsed: URL | null = null;
    try { parsed = new URL(String(options.baseUrl)); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new Error('airtable data source options.baseUrl must be an HTTPS URL without credentials or a fragment');
    }
  }
  if (options.writeback !== undefined) {
    const wb = options.writeback;
    if (!wb || typeof wb !== 'object' || Array.isArray(wb)) {
      throw new Error('airtable writeback must be an object');
    }
    const fields = [wb.statusField, wb.urlField, wb.sha256Field].filter((f): f is string => f !== undefined);
    if (!fields.length) {
      throw new Error('airtable writeback requires at least one of statusField, urlField or sha256Field');
    }
    for (const field of fields) {
      if (typeof field !== 'string' || !field.trim() || field.length > 128) {
        throw new Error('airtable writeback field names must be 1 to 128 non-empty characters');
      }
    }
  }
}

function bearerToken(sourceId: string, secret: string | undefined): string {
  if (!secret?.trim()) throw new Error(`airtable data source ${sourceId} has no credential`);
  const trimmed = secret.trim();
  const raw = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!raw || /[\r\n]/.test(raw)) throw new Error(`airtable data source ${sourceId} PAT credential is invalid`);
  return raw;
}

interface AirtableRecordWire {
  id?: unknown;
  fields?: unknown;
}

interface AirtablePageWire {
  records?: unknown;
  offset?: unknown;
}

export function createAirtableDataSource(
  id: string,
  options: AirtableDataSourceOptions,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): DataSourceDriver {
  validateAirtableDataSource(options);
  const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const token = bearerToken(id, secret);

  return {
    id,
    kind: 'airtable',

    async readRows(target, query) {
      const table = target.trim();
      if (!table) throw new Error('airtable data source requires a table name or id');
      const rows: Record<string, unknown>[] = [];
      let offset: string | undefined;
      const view = query?.view ?? options.view;

      for (let page = 0; page < MAX_PAGES; page++) {
        const params = new URLSearchParams();
        if (view) params.set('view', view);
        if (offset) params.set('offset', offset);
        const qs = params.toString();
        const url = `${base}/v0/${encodeURIComponent(options.baseId)}/${encodeURIComponent(table)}${qs ? `?${qs}` : ''}`;
        const response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`airtable list records failed (${response.status})`);
        }
        const body = (await response.json()) as AirtablePageWire;
        const records = Array.isArray(body.records) ? (body.records as AirtableRecordWire[]) : [];
        for (const rec of records) {
          if (!rec || typeof rec.id !== 'string' || !rec.id) {
            throw new Error('airtable record is missing an id');
          }
          const fields = rec.fields && typeof rec.fields === 'object' && !Array.isArray(rec.fields)
            ? (rec.fields as Record<string, unknown>)
            : {};
          rows.push({ ...fields, _recordId: rec.id });
        }
        if (typeof body.offset === 'string' && body.offset) {
          offset = body.offset;
        } else {
          offset = undefined;
          break;
        }
      }
      if (offset) throw new Error(`airtable table exceeded ${MAX_PAGES} pages`);

      return {
        sourceId: id,
        kind: 'airtable',
        target: table,
        rows,
        sha256: sha256Hex(canonicalJson(rows)),
        fetchedAt: new Date().toISOString(),
      };
    },

    async writeBack(target: string, entries: DataSourceWritebackEntry[]) {
      const wb = options.writeback;
      if (!wb || (!wb.statusField && !wb.urlField && !wb.sha256Field)) {
        throw new Error(`airtable data source ${id} has no writeback fields configured`);
      }
      const table = target.trim();
      if (!table) throw new Error('airtable writeback requires a table name or id');
      const updates: Array<{ id: string; fields: Record<string, string> }> = [];
      for (const entry of entries) {
        if (!entry.recordKey || !/^[A-Za-z0-9_-]{1,64}$/.test(entry.recordKey)) {
          throw new Error(`airtable writeback recordKey "${entry.recordKey}" is invalid`);
        }
        const fields: Record<string, string> = {};
        if (wb.statusField && entry.status !== undefined) fields[wb.statusField] = entry.status;
        if (wb.urlField && entry.url !== undefined) fields[wb.urlField] = entry.url;
        if (wb.sha256Field && entry.sha256 !== undefined) fields[wb.sha256Field] = entry.sha256;
        if (Object.keys(fields).length) updates.push({ id: entry.recordKey, fields });
      }
      let updated = 0;
      const url = `${base}/v0/${encodeURIComponent(options.baseId)}/${encodeURIComponent(table)}`;
      for (let i = 0; i < updates.length; i += PATCH_BATCH_SIZE) {
        const chunk = updates.slice(i, i + PATCH_BATCH_SIZE);
        const response = await fetchImpl(url, {
          method: 'PATCH',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ records: chunk, typecast: false }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`airtable writeback PATCH failed (${response.status})`);
        }
        await response.body?.cancel().catch(() => {});
        updated += chunk.length;
      }
      return { updated };
    },
  };
}
