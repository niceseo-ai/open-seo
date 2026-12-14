import Papa from "papaparse";

export type CsvValue = string | number | boolean | null | undefined;

export type ExportValue = string | number | boolean;

export function buildCsv(headers: string[], rows: CsvValue[][]): string {
  const normalizedHeaders = headers.map((header) => {
    const sanitized = sanitizeCsvValue(header);
    return typeof sanitized === "string" ? sanitized : String(sanitized);
  });
  const normalizedRows = rows.map((row) =>
    row.map((value) => normalizeExportValue(value ?? "")),
  );

  return Papa.unparse(
    {
      fields: normalizedHeaders,
      data: normalizedRows,
    },
    {
      quotes: true,
      newline: "\n",
    },
  );
}

export function normalizeExportValue(value: CsvValue): ExportValue {
  const normalized =
    typeof value === "number" ? roundExportNumber(value) : value;
  return sanitizeCsvValue(normalized ?? "");
}

function roundExportNumber(value: number): number | string {
  if (!Number.isFinite(value)) return "";
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Decimal text for CSV cells. Non-finite numbers become an empty cell. */
export function csvFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "";
  return value.toFixed(digits);
}

// Prevent CSV/TSV injection (formula injection) by prefixing dangerous
// characters with a single quote. Leading spaces and control characters do
// not bypass the check. See OWASP guidance:
// https://owasp.org/www-community/attacks/CSV_Injection
const C0_CLASS = `${String.fromCharCode(0)}-${String.fromCharCode(31)}`;
const FORMULA_PREFIX = new RegExp(`^(?:[${C0_CLASS} ]*)[=+@${C0_CLASS}-]`);

function sanitizeCsvValue(
  value: string | number | boolean,
): string | number | boolean {
  if (typeof value !== "string" || value.length === 0) {
    return value;
  }

  if (FORMULA_PREFIX.test(value)) {
    return `'${value}`;
  }

  return value;
}

export function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
