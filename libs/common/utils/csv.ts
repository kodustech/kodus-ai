// Imported by the web app too (the subscription page exports its tables):
// keep this file free of Node and server-only imports.

export type CsvCell = string | number | boolean | null | undefined;

const NEEDS_QUOTES = /[",\r\n]/;

// A spreadsheet runs a cell starting with one of these as a formula. Names
// come from git hosts and are written by whoever owns the account.
const FORMULA_START = /^[=+\-@\t\r]/;

const field = (cell: CsvCell): string => {
    if (cell === null || cell === undefined) return '';
    if (typeof cell !== 'string') return String(cell);

    const text = FORMULA_START.test(cell) ? `'${cell}` : cell;

    return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * RFC 4180 CSV: CRLF after every record, fields with a comma, quote or line
 * break quoted. Starts with a UTF-8 BOM unless `bom: false`, so Excel reads
 * accented names as UTF-8.
 */
export function toCsv(
    header: ReadonlyArray<string>,
    rows: ReadonlyArray<ReadonlyArray<CsvCell>>,
    options: { bom?: boolean } = {},
): string {
    const records = [header, ...rows].map(
        (record) => `${record.map(field).join(',')}\r\n`,
    );

    return `${options.bom === false ? '' : '\uFEFF'}${records.join('')}`;
}
