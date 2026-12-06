// SPDX-License-Identifier: MPL-2.0

export const DATA_SOURCE_KINDS = ['google-sheets', 'airtable'] as const;
export type DataSourceKind = (typeof DATA_SOURCE_KINDS)[number];

export interface ConfigDataSource {
  id: string;
  kind: DataSourceKind;
  label: string;
  credentialRef: string;
  enabled?: boolean;
  groups?: string[] | '*';
  options: Record<string, unknown>;
}

export interface DataSourceReadResult {
  sourceId: string;
  kind: DataSourceKind;
  target: string;
  rows: Record<string, unknown>[];
  sha256: string;
  fetchedAt: string;
}

export interface DataSourceWritebackEntry {
  recordKey: string;
  status?: string;
  url?: string;
  sha256?: string;
}

export interface DataSourceDriver {
  readonly id: string;
  readonly kind: DataSourceKind;
  readRows(target: string, query?: Record<string, string>): Promise<DataSourceReadResult>;
  writeBack?(target: string, entries: DataSourceWritebackEntry[]): Promise<{ updated: number }>;
}

export function dataSourceExposedTo(source: ConfigDataSource, groups: readonly string[]): boolean {
  if (source.enabled === false) return false;
  if (!source.groups || source.groups === '*') return true;
  return source.groups.some((group) => groups.includes(group));
}
