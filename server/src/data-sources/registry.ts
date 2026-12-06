// SPDX-License-Identifier: MPL-2.0
import { createAirtableDataSource, validateAirtableDataSource, type AirtableDataSourceOptions } from './airtable.ts';
import { createGoogleSheetsDataSource, validateGoogleSheetsDataSource, type GoogleSheetsDataSourceOptions } from './google-sheets.ts';
import type { ConfigDataSource, DataSourceDriver } from './types.ts';

export function validateDataSourceConfig(source: ConfigDataSource): void {
  switch (source.kind) {
    case 'google-sheets':
      validateGoogleSheetsDataSource(source.options as unknown as GoogleSheetsDataSourceOptions);
      break;
    case 'airtable':
      validateAirtableDataSource(source.options as unknown as AirtableDataSourceOptions);
      break;
    default:
      throw new Error(`unknown data source kind: ${String((source as { kind?: unknown }).kind)}`);
  }
}

export function createDataSourceDriver(
  source: ConfigDataSource,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): DataSourceDriver {
  switch (source.kind) {
    case 'google-sheets':
      return createGoogleSheetsDataSource(source.id, source.options as unknown as GoogleSheetsDataSourceOptions, secret, fetchImpl);
    case 'airtable':
      return createAirtableDataSource(source.id, source.options as unknown as AirtableDataSourceOptions, secret, fetchImpl);
    default:
      throw new Error(`data source kind not implemented: ${String((source as { kind?: unknown }).kind)}`);
  }
}
