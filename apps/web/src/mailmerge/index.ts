/** The mail-merge feature's surface: CSV import, field helpers, record preview and all-records export. */
export {
  checkCsvFileSize,
  describeCsvError,
  describeCsvTable,
  importCsvText,
  MAX_CSV_BYTES,
  MAX_CSV_COLUMNS,
  MAX_CSV_ROWS,
  type CsvImportFailure,
  type CsvImportResult,
  type CsvImportSuccess,
  type CsvLimitCode,
} from "./csv.js";
export {
  csvColumnChip,
  diffFields,
  insertMergeToken,
  insertionTargetStoryId,
  mergeToken,
  type CsvColumnChip,
  type FieldDiff,
  type TextCaret,
} from "./fields.js";
export {
  buildSampleCsv,
  csvCell,
  DEFAULT_SAMPLE_FIELDS,
  sampleCsvDownload,
  SAMPLE_CSV_FILE_NAME,
  SAMPLE_RECORD_COUNT,
  type SampleCsvDownload,
} from "./sampleCsv.js";
export {
  clampRecordIndex,
  clampRecordRange,
  describeRecordRange,
  previewRecord,
  rangeRecordCount,
  recordLabel,
  selectRecordRange,
  type RecordPreview,
  type RecordRange,
} from "./preview.js";
export {
  combinePdfs,
  MAX_MERGE_PAGES,
  mergeFileStem,
  mergedPageBudget,
  mergedPdfFileName,
  mergedZipFileName,
  pagesPerRecord,
  recordPdfFileName,
  runMergeExport,
  type MergeExportKind,
  type MergeExportOptions,
  type MergeExportResult,
} from "./mergeExport.js";
export { crc32, zipStore, type ZipEntry } from "./zip.js";
