/**
 * Wealthfront Cash Account (savings/investment) PDF statement parser.
 *
 * Statement structure:
 *  - Header block: Starting Balance / Ending Balance with dates
 *  - Section II: Account Activity. Each table starts with a column-header run "Date … Amount"; the table kind is
 *    classified by the columns present (not by an exact line sequence, so added columns don't drop a table):
 *      A) has Status            → deposits (Received) and withdrawals (Disbursed); may carry an Initiator column
 *      B) Method only           → transfers between Wealthfront and Program Banks (SKIP — internal FDIC sweeps)
 *      C) has Interest Period   → interest payments
 *  - Daily "Balance and Interest Rate Details" table (skipped)
 *  - Miscellaneous Credits table (Date / Description / Amount) — promo/cash credits, after the balance table
 *
 * Amounts are already signed in the PDF: deposits positive, withdrawals negative, interest positive.
 * Program-bank transfer rows are internal account rebalancing and carry no cash-flow meaning.
 *
 * Fail-closed: an unrecognized "Date … Amount" header is reported in diagnostics (its rows are not guessed at), and
 * the parsed rows are reconciled against Starting/Ending Balance so a silently dropped table shows as a mismatch.
 */

import type { NormalizedRawPayload } from "./types.js";
import type { BoaStatementBalances } from "./boa-checking-savings-csv.js";
import { extractPdfText } from "./pdf-text.js";
import { parseAmount } from "./tabular-helpers.js";

const MONTH_MAP: Record<string, string> = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12"
};

const SHORT_DATE_RE = /^\d{1,2}\/\d{1,2}\/\d{4}$/;
const AMOUNT_RE = /^-?\$[\d,]+\.\d{2}$/;
const PAGE_NUMBER_RE = /^Page \d+ of \d+$/i;
/** Running page header: "<Name> | <Account name> | <Period>". */
const PAGE_HEADER_RE = /^[^|]+\|[^|]+\|[^|]+$/;
/** Max column labels between "Date" and "Amount" before we stop treating the run as a header. */
const MAX_HEADER_COLUMNS = 6;

/** Convert "Month D, YYYY" → YYYY-MM-DD. Returns null if not parseable. */
function longDateToIso(raw: string): string | null {
  const m = raw.trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})$/);
  if (!m) {
    return null;
  }
  const month = MONTH_MAP[m[1]!.toLowerCase()];
  if (!month) {
    return null;
  }
  return `${m[3]}-${month}-${m[2]!.padStart(2, "0")}`;
}

/** Convert M/D/YYYY → YYYY-MM-DD. Returns null if not parseable. */
function shortDateToIso(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) {
    return null;
  }
  return `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
}

type SectionType = "none" | "activity" | "interest" | "misc_credits" | "transfers_skip" | "unknown";

export type WealthfrontPdfDiagnostics = {
  /** Every table header seen, in order, with its classified kind and the columns between Date and Amount. */
  sections: Array<{ kind: Exclude<SectionType, "none">; columns: string[] }>;
  /** Column lists of "Date … Amount" headers that matched no known table kind (their rows are not imported). */
  unrecognizedHeaders: string[][];
  /** Dated rows seen under unrecognized headers (dropped). */
  rowsInUnrecognizedSections: number;
  /** Starting balance + sum(parsed rows) vs Ending balance. */
  reconciliation: {
    status: "ok" | "mismatch" | "insufficient_data";
    beginning: number | null;
    ending: number | null;
    netActivity: number;
    expectedEnding: number | null;
    variance: number | null;
  };
};

export type WealthfrontPdfParseResult = {
  rows: NormalizedRawPayload[];
  statementBalances: BoaStatementBalances | null;
  diagnostics: WealthfrontPdfDiagnostics;
};

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function classifyColumns(columns: string[]): Exclude<SectionType, "none"> {
  const lower = new Set(columns.map((c) => c.toLowerCase()));
  if (lower.has("interest period")) {
    return "interest";
  }
  if (lower.has("status")) {
    return "activity";
  }
  if (lower.has("description")) {
    return "misc_credits";
  }
  if (columns.length === 1 && lower.has("method")) {
    return "transfers_skip";
  }
  return "unknown";
}

/**
 * Detect a table header at lines[i]: "Date", then up to MAX_HEADER_COLUMNS label lines, then "Amount".
 * Returns the classified section, its middle columns, and the index just past "Amount"; null if no header here.
 */
function detectHeader(
  lines: string[],
  i: number
): { section: Exclude<SectionType, "none">; columns: string[]; next: number } | null {
  if (lines[i]!.toLowerCase() !== "date") {
    return null;
  }
  const columns: string[] = [];
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j]!;
    if (!l) {
      continue;
    }
    if (l.toLowerCase() === "amount") {
      return { section: classifyColumns(columns), columns, next: j + 1 };
    }
    if (SHORT_DATE_RE.test(l) || AMOUNT_RE.test(l) || columns.length >= MAX_HEADER_COLUMNS) {
      return null;
    }
    columns.push(l);
  }
  return null;
}

/** True for lines that are footnote markers (single or small integers). */
function isFootnote(line: string): boolean {
  return /^\d{1,2}$/.test(line.trim());
}

/** Map a row's cells onto the header columns; extra cells (wrapped text) merge into the last column. */
function mapCells(columns: string[], cells: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (columns.length === 0) {
    return out;
  }
  columns.forEach((col, idx) => {
    const key = col.toLowerCase();
    const isLast = idx === columns.length - 1;
    const value = isLast ? cells.slice(idx).join(" ") : (cells[idx] ?? "");
    out[key] = collapseWs(value);
  });
  return out;
}

function buildDescription(section: SectionType, fields: Record<string, string>, amount: number): string {
  if (section === "interest") {
    const period = fields["interest period"] ?? "";
    return period ? `Interest - ${period}` : "Interest Payment";
  }
  if (section === "misc_credits") {
    const desc = fields["description"] ?? "";
    return desc ? `Wealthfront Credit - ${desc}` : "Wealthfront Credit";
  }
  // activity: "<Method> <Deposit|Withdrawal>[ - <Initiator>]"
  const method = fields["method"] || "Wealthfront";
  const direction = amount >= 0 ? "Deposit" : "Withdrawal";
  const base = /\b(deposit|withdrawal)\b/i.test(method) ? method : `${method} ${direction}`;
  const initiator = fields["initiator"] ?? "";
  return initiator && initiator !== "--" ? `${base} - ${initiator}` : base;
}

export async function parseWealthfrontInvestmentPdf(buffer: Buffer): Promise<WealthfrontPdfParseResult> {
  const text = await extractPdfText(buffer);
  return parseWealthfrontFromText(text);
}

export function parseWealthfrontFromText(text: string): WealthfrontPdfParseResult {
  // --- Starting + Ending balance extraction from the header block ---
  // Use \s+ to tolerate varying whitespace / line-ending styles from pdf-parse output.
  let beginningBalance: number | null = null;
  let beginningBalanceDate: string | null = null;
  let endingBalance: number | null = null;
  let endingBalanceDate: string | null = null;

  const startingBalanceMatch = text.match(/([A-Za-z]+ \d{1,2}, \d{4})\s+Starting Balance\s+\$([\d,]+\.\d{2})/);
  if (startingBalanceMatch) {
    const parsed = parseAmount(startingBalanceMatch[2]!);
    const iso = longDateToIso(startingBalanceMatch[1]!);
    if (parsed !== null && iso) {
      beginningBalance = parsed;
      beginningBalanceDate = iso;
    }
  }

  const endingBalanceMatch = text.match(/([A-Za-z]+ \d{1,2}, \d{4})\s+Ending Balance\s+\$([\d,]+\.\d{2})/);
  if (endingBalanceMatch) {
    const parsed = parseAmount(endingBalanceMatch[2]!);
    const iso = longDateToIso(endingBalanceMatch[1]!);
    if (parsed !== null && iso) {
      endingBalance = parsed;
      endingBalanceDate = iso;
    }
  }

  const statementBalances: BoaStatementBalances | null =
    endingBalance !== null && endingBalanceDate
      ? {
          currency: "USD",
          beginning: beginningBalance,
          ending: endingBalance,
          asOfStart: beginningBalanceDate,
          asOfEnd: endingBalanceDate,
          source: "wealthfront_investment_pdf"
        }
      : null;

  const sections: WealthfrontPdfDiagnostics["sections"] = [];
  const unrecognizedHeaders: string[][] = [];
  let rowsInUnrecognizedSections = 0;
  const out: NormalizedRawPayload[] = [];

  // --- Slices to scan: Account Activity (up to the daily balance table) + Miscellaneous Credits ---
  const slices: string[] = [];
  const activityM = /(?:II\.\s*)?Account Activity\b/i.exec(text);
  const stopMarker = "Balance and Interest Rate Details";
  const activityEnd = activityM ? text.indexOf(stopMarker, activityM.index) : -1;
  if (activityM) {
    slices.push(activityEnd > 0 ? text.slice(activityM.index, activityEnd) : text.slice(activityM.index));
  }
  // Scan Miscellaneous Credits separately only when the activity slice doesn't already cover it
  // (it sits after the daily balance table, which ends the activity slice).
  const miscM = /^Miscellaneous Credits\b/m.exec(text);
  if (miscM && (!activityM || (activityEnd > 0 && miscM.index > activityEnd))) {
    slices.push(text.slice(miscM.index));
  }

  for (const slice of slices) {
    const lines = slice.split(/\r?\n/).map((l) => l.trim());
    let section: SectionType = "none";
    let columns: string[] = [];
    let rowDate: string | null = null;
    let cells: string[] = [];

    const flushRow = (amountLine: string): void => {
      if (!rowDate) {
        return;
      }
      const amount = parseAmount(amountLine);
      if (amount !== null) {
        const fields = mapCells(columns, cells);
        const description = buildDescription(section, fields, amount);
        const sourceRow: Record<string, string> = { date: rowDate, description, amount: amountLine };
        for (const k of ["method", "status", "initiator"]) {
          if (fields[k]) {
            sourceRow[k] = fields[k]!;
          }
        }
        out.push({
          txn_date: rowDate,
          posting_date: rowDate,
          description,
          amount,
          source_row: sourceRow
        });
      }
      rowDate = null;
      cells = [];
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;

      // Hard stop on daily balance table / disclosures
      if (line === stopMarker || line.startsWith("Disclosures")) {
        break;
      }

      const header = detectHeader(lines, i);
      if (header !== null) {
        rowDate = null;
        cells = [];
        section = header.section;
        columns = header.columns;
        sections.push({ kind: header.section, columns: header.columns });
        if (header.section === "unknown") {
          unrecognizedHeaders.push(header.columns);
        }
        i = header.next;
        continue;
      }

      if (section === "none" || section === "transfers_skip") {
        i++;
        continue;
      }

      if (section === "unknown") {
        if (SHORT_DATE_RE.test(line)) {
          rowsInUnrecognizedSections++;
        }
        i++;
        continue;
      }

      // Skip blank lines, footnote markers, page furniture; "Total" closes any pending row
      if (!line || isFootnote(line) || PAGE_NUMBER_RE.test(line) || PAGE_HEADER_RE.test(line)) {
        i++;
        continue;
      }
      if (line === "Total") {
        rowDate = null;
        cells = [];
        i++;
        continue;
      }

      // Date line → start a new row
      if (SHORT_DATE_RE.test(line)) {
        const iso = shortDateToIso(line);
        if (iso) {
          rowDate = iso;
          cells = [];
        }
        i++;
        continue;
      }

      // Amount line → flush the row
      if (AMOUNT_RE.test(line)) {
        flushRow(line);
        i++;
        continue;
      }

      // Cell text (method, status, initiator, period, description…)
      if (rowDate) {
        cells.push(line);
      }
      i++;
    }
  }

  const netActivity = roundMoney(out.reduce((s, r) => s + r.amount, 0));
  let reconciliation: WealthfrontPdfDiagnostics["reconciliation"];
  if (beginningBalance !== null && endingBalance !== null) {
    const expectedEnding = roundMoney(beginningBalance + netActivity);
    const variance = roundMoney(endingBalance - expectedEnding);
    reconciliation = {
      status: Math.abs(variance) <= 0.01 ? "ok" : "mismatch",
      beginning: beginningBalance,
      ending: endingBalance,
      netActivity,
      expectedEnding,
      variance
    };
  } else {
    reconciliation = {
      status: "insufficient_data",
      beginning: beginningBalance,
      ending: endingBalance,
      netActivity,
      expectedEnding: null,
      variance: null
    };
  }

  return {
    rows: out,
    statementBalances,
    diagnostics: { sections, unrecognizedHeaders, rowsInUnrecognizedSections, reconciliation }
  };
}
