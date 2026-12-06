// SPDX-License-Identifier: MPL-2.0
import { canonicalJson, sha256Hex } from '../lib/crypto.ts';
import { getAccessToken, parseOAuthCredential } from '../catalog/providers/oauth.ts';
import type { DataSourceDriver, DataSourceWritebackEntry } from './types.ts';

export interface GoogleSheetsWritebackOptions {
  sheet?: string;
  statusColumn?: string;
  urlColumn?: string;
  sha256Column?: string;
}

export interface GoogleSheetsDataSourceOptions {
  spreadsheetId: string;
  baseUrl?: string;
  tokenUrl?: string;
  defaultRange?: string;
  writeback?: GoogleSheetsWritebackOptions;
}

const DEFAULT_BASE_URL = 'https://sheets.googleapis.com';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const COL_RE = /^[A-Z]{1,3}$/;

export function validateGoogleSheetsDataSource(options: GoogleSheetsDataSourceOptions): void {
  if (!options || typeof options.spreadsheetId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(options.spreadsheetId)) {
    throw new Error('google-sheets data source requires a valid spreadsheetId');
  }
  for (const key of ['baseUrl', 'tokenUrl'] as const) {
    const raw = options[key];
    if (raw === undefined) continue;
    let parsed: URL | null = null;
    try { parsed = new URL(String(raw)); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new Error(`google-sheets data source options.${key} must be an HTTPS URL without credentials or a fragment`);
    }
  }
  if (options.writeback !== undefined) {
    const wb = options.writeback;
    if (!wb || typeof wb !== 'object' || Array.isArray(wb)) {
      throw new Error('google-sheets writeback must be an object');
    }
    const cols = [wb.statusColumn, wb.urlColumn, wb.sha256Column].filter((c): c is string => c !== undefined);
    if (!cols.length) {
      throw new Error('google-sheets writeback requires at least one of statusColumn, urlColumn or sha256Column');
    }
    for (const col of cols) {
      if (typeof col !== 'string' || !COL_RE.test(col)) {
        throw new Error(`google-sheets writeback column "${String(col)}" must be an uppercase A1 column letter (A-ZZZ)`);
      }
    }
  }
}

async function resolveBearerToken(
  sourceId: string,
  secret: string | undefined,
  tokenUrl: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (!secret?.trim()) throw new Error(`google-sheets data source ${sourceId} has no credential`);
  const trimmed = secret.trim();
  if (trimmed.startsWith('{')) {
    const cred = parseOAuthCredential(trimmed);
    return getAccessToken({ providerId: `sheets:${sourceId}`, cred, tokenUrl, fetchImpl });
  }
  const raw = trimmed.toLowerCase().startsWith('bearer:') ? trimmed.slice('bearer:'.length).trim() : trimmed;
  if (!raw || /[\r\n]/.test(raw)) throw new Error(`google-sheets data source ${sourceId} bearer token is invalid`);
  return raw;
}

function sheetPrefixOf(range: string, explicitSheet?: string): string {
  const sheet = explicitSheet?.trim() || (range.includes('!') ? range.slice(0, range.indexOf('!')).replace(/^'|'$/g, '') : '');
  if (!sheet) return '';
  return /^[A-Za-z0-9_]+$/.test(sheet) ? `${sheet}!` : `'${sheet.replace(/'/g, "''")}'!`;
}

export function createGoogleSheetsDataSource(
  id: string,
  options: GoogleSheetsDataSourceOptions,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): DataSourceDriver {
  validateGoogleSheetsDataSource(options);
  const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const tokenUrl = options.tokenUrl ?? DEFAULT_TOKEN_URL;

  return {
    id,
    kind: 'google-sheets',

    async readRows(target) {
      const range = (target || options.defaultRange || 'Sheet1').trim();
      if (!range) throw new Error('google-sheets data source requires a sheet range');
      const token = await resolveBearerToken(id, secret, tokenUrl, fetchImpl);
      const url = `${base}/v4/spreadsheets/${encodeURIComponent(options.spreadsheetId)}/values/${encodeURIComponent(range)}`;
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
        throw new Error(`google-sheets values read failed (${response.status})`);
      }
      const body = (await response.json()) as { values?: unknown[][] };
      const grid = Array.isArray(body.values) ? body.values : [];
      if (grid.length < 2) {
        return {
          sourceId: id,
          kind: 'google-sheets',
          target: range,
          rows: [],
          sha256: sha256Hex('[]'),
          fetchedAt: new Date().toISOString(),
        };
      }
      const headers = grid[0]!.map((cell) => String(cell ?? '').trim());
      if (headers.some((h) => !h)) throw new Error('google-sheets header row contains an empty column name');
      const dup = headers.find((h, idx) => headers.indexOf(h) !== idx);
      if (dup) throw new Error(`google-sheets header row repeats column "${dup}"`);

      const rows: Record<string, unknown>[] = [];
      for (let r = 1; r < grid.length; r++) {
        const line = grid[r] ?? [];
        const cells = headers.map((_, idx) => (line[idx] === undefined || line[idx] === null ? '' : String(line[idx])));
        if (cells.every((val) => val === '')) continue;
        const rowObj: Record<string, unknown> = { _rowNumber: r + 1 };
        headers.forEach((header, idx) => {
          rowObj[header] = cells[idx]!;
        });
        rows.push(rowObj);
      }
      return {
        sourceId: id,
        kind: 'google-sheets',
        target: range,
        rows,
        sha256: sha256Hex(canonicalJson(rows)),
        fetchedAt: new Date().toISOString(),
      };
    },

    async writeBack(target: string, entries: DataSourceWritebackEntry[]) {
      const wb = options.writeback;
      if (!wb || (!wb.statusColumn && !wb.urlColumn && !wb.sha256Column)) {
        throw new Error(`google-sheets data source ${id} has no writeback columns configured`);
      }
      if (!entries.length) return { updated: 0 };
      const prefix = sheetPrefixOf(target || options.defaultRange || '', wb.sheet);
      const data: Array<{ range: string; values: string[][] }> = [];
      for (const entry of entries) {
        const rowNum = Number(entry.recordKey);
        if (!Number.isSafeInteger(rowNum) || rowNum < 2) {
          throw new Error(`google-sheets writeback recordKey "${entry.recordKey}" must be a spreadsheet row number >= 2`);
        }
        if (wb.statusColumn && entry.status !== undefined) {
          data.push({ range: `${prefix}${wb.statusColumn}${rowNum}`, values: [[entry.status]] });
        }
        if (wb.urlColumn && entry.url !== undefined) {
          data.push({ range: `${prefix}${wb.urlColumn}${rowNum}`, values: [[entry.url]] });
        }
        if (wb.sha256Column && entry.sha256 !== undefined) {
          data.push({ range: `${prefix}${wb.sha256Column}${rowNum}`, values: [[entry.sha256]] });
        }
      }
      if (!data.length) return { updated: 0 };
      const token = await resolveBearerToken(id, secret, tokenUrl, fetchImpl);
      const url = `${base}/v4/spreadsheets/${encodeURIComponent(options.spreadsheetId)}/values:batchUpdate`;
      const response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ valueInputOption: 'RAW', data }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`google-sheets batchUpdate failed (${response.status})`);
      }
      await response.body?.cancel().catch(() => {});
      return { updated: data.length };
    },
  };
}
