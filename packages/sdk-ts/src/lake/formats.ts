/**
 * Export/import file formats of the lake. Kept apart from `DataLake` (and apache-arrow) so a UI can
 * list formats without loading the lake.
 */

export type ExportFormat = 'parquet' | 'csv' | 'arrow';
export const EXPORT_FORMATS: readonly ExportFormat[] = ['parquet', 'csv', 'arrow'];

export const COMPRESSIONS: Record<ExportFormat, readonly string[]> = {
  parquet: ['zstd', 'snappy', 'gzip', 'uncompressed'],
  csv: ['uncompressed', 'gzip', 'zstd'],
  // apache-arrow (JS) writes uncompressed IPC only; compressed exports come from the Python SDK.
  arrow: ['uncompressed'],
};
export const DEFAULT_COMPRESSION: Record<ExportFormat, string> = { parquet: 'zstd', csv: 'uncompressed', arrow: 'uncompressed' };
export const CSV_SUFFIX: Record<string, string> = { uncompressed: '.csv', gzip: '.csv.gz', zstd: '.csv.zst' };
export const MIME: Record<ExportFormat, string> = {
  parquet: 'application/vnd.apache.parquet',
  csv: 'text/csv',
  arrow: 'application/vnd.apache.arrow.file',
};

/** File name suffixes `detectFormat` recognizes, e.g. for a file input's `accept`. */
export const FILE_SUFFIXES: Record<ExportFormat, readonly string[]> = {
  parquet: ['.parquet', '.pq'],
  csv: Object.values(CSV_SUFFIX),
  arrow: ['.arrow', '.arrows', '.feather', '.ipc'],
};

/** Format of a file name by suffix, as in the Python SDK. */
export function detectFormat(fileName: string): ExportFormat {
  const name = fileName.toLowerCase();
  const format = EXPORT_FORMATS.find((f) => FILE_SUFFIXES[f].some((suffix) => name.endsWith(suffix)));
  if (format === undefined) throw new RangeError(`${fileName}: cannot tell the format from the name; pass format explicitly`);
  return format;
}

export function csvCompressionOf(fileName: string): string {
  const name = fileName.toLowerCase();
  if (name.endsWith('.csv.gz')) return 'gzip';
  if (name.endsWith('.csv.zst')) return 'zstd';
  return 'uncompressed';
}
