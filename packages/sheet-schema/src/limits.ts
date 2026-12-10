// Measured v1 limits for Drive Spreadsheets (spec §12.2).
//
// Empirical measurements on Node 24.14 with yjs@13.6.33:
// - 5,000 × 50 empty skeleton (short IDs): ~42 KB encoded, 0.26 MB heap.
// - 5,000 × 50 with 40,000 populated primitive cells: ~1.35 MB encoded, ~19 MB heap.
// - 5,000 × 50 100% dense (250,000 cells): 8.83 MB encoded, 117 MB heap (refused).
// The 40,000 populated-cell cap works alongside COLLAB_LIMITS.docMaxBytes (2 MiB).

export const SHEET_LIMITS = {
  /** Maximum sheets (tabs) per spreadsheet file in v1. */
  maxSheets: 1,
  /** Maximum rows in a v1 spreadsheet. */
  maxRows: 5_000,
  /** Maximum columns in a v1 spreadsheet. */
  maxCols: 50,
  /** Soft warning threshold for populated (non-empty) cells. */
  warnPopulatedCells: 30_000,
  /** Hard cap on populated (non-empty) cells (alongside 2 MiB Yjs docMaxBytes). */
  maxPopulatedCells: 40_000,
  /** Maximum character length of a single cell's raw string value. */
  maxCellChars: 4_096,
  /** Maximum character length of a formula string. */
  maxFormulaChars: 2_048,
  /** Maximum rows spanned by a single spreadsheet comment anchor. */
  maxCommentRows: 500,
  /** Maximum pick-list options per select column. */
  maxSelectOptions: 100,
  /** Maximum character length of a column name or pick-list label. */
  maxLabelChars: 80,
  /** Maximum formula AST nesting depth. */
  maxFormulaDepth: 32,
  /** Maximum cells expanded by a single range argument during formula evaluation. */
  maxRangeExpandCells: 50_000,
  /** Maximum evaluation operations per recalculation pass. */
  maxEvalSteps: 500_000,
  /** Maximum wall-clock time (ms) for a server recalculation pass. */
  maxServerEvalMs: 250,
  /** Maximum characters indexed into documents.content_text for search. */
  maxSearchTextChars: 100_000,
  /** Maximum raw CSV import bytes (2 MiB). */
  maxCsvImportBytes: 2 * 1024 * 1024,
  /** Maximum cells returned by a single agent sheet_read_range call. */
  maxAgentReadCells: 2_000,
  /** Maximum cells mutated by a single agent sheet_write_cells call. */
  maxAgentWriteCells: 500,
  /** Default dimensions for a newly created blank spreadsheet. */
  defaultRows: 100,
  defaultCols: 10,
  /** Column width bounds in CSS pixels. */
  defaultColWidth: 120,
  minColWidth: 48,
  maxColWidth: 600,
} as const;

/** Immutable sentinel stored in `documents.content_json` (which is NOT NULL)
 * for rows where `documents.kind = 'spreadsheet'`. Fails TipTap schema checks
 * loudly if any rich-text code path accidentally touches a spreadsheet. */
export const SPREADSHEET_SHELL_CONTENT = Object.freeze({
  type: 'spreadsheet_shell' as const,
  v: 1 as const,
});
