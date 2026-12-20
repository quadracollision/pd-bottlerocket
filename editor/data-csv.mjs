import { collection, isRecord } from './data-json.mjs';

export function parseCsv(input, delimiter = ',') {
  return Array.from(readCsvRecords([input], delimiter));
}

export function* readCsvRecords(chunks, delimiter = ',') {
  let row = [], field = '', state = 'start';
  let headers, record = 0, first = true, afterCR = false;
  const finishField = () => { row.push(field); field = ''; state = 'start'; };
  function finishRecord() {
    finishField();
    const fields = row;
    row = [];
    record++;
    if (record === 1) {
      if (new Set(fields).size !== fields.length) throw new Error('CSV headers must be unique.');
      headers = fields;
      return;
    }
    if (fields.length !== headers.length) throw new Error(`CSV row ${record} has the wrong number of fields.`);
    return Object.fromEntries(headers.map((header, column) => [header, fields[column]]));
  }

  for (const chunk of chunks) {
    for (const char of chunk) {
      if (first) {
        first = false;
        if (char === '\uFEFF') continue;
      }
      if (afterCR) {
        afterCR = false;
        if (char === '\n') continue;
      }
      if (state === 'quoted') {
        if (char === '"') state = 'closed';
        else field += char;
      } else if (char === delimiter) {
        finishField();
      } else if (char === '\r' || char === '\n') {
        afterCR = char === '\r';
        const value = finishRecord();
        if (value !== undefined) yield value;
      } else if (state === 'closed' && char === '"') {
        field += '"';
        state = 'quoted';
      } else if (state === 'start' && char === '"') {
        state = 'quoted';
      } else {
        if (state === 'closed' || char === '"') throw new Error('Invalid quote in CSV field.');
        field += char;
        state = 'unquoted';
      }
    }
  }

  if (state === 'quoted') throw new Error('Unclosed quoted CSV field.');
  if (row.length || state !== 'start') {
    const value = finishRecord();
    if (value !== undefined) yield value;
  }
}

function field(value, delimiter) {
  if (value === null || value === undefined) return '';
  const cell = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /["\r\n]/.test(cell) || cell.includes(delimiter) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

export function csvHeader(columns, delimiter = ',') {
  return columns.map((column) => field(column, delimiter)).join(delimiter) + '\r\n';
}

export function csvRecord(row, columns, delimiter = ',') {
  if (!isRecord(row)) throw new Error('CSV output requires records to be objects.');
  return columns.map((key) => field(Object.hasOwn(row, key) ? row[key] : undefined, delimiter))
    .join(delimiter) + '\r\n';
}

export function validateCsvColumns(columns) {
  if (!Array.isArray(columns) || !columns.length || [...columns].some((column) => typeof column !== 'string') ||
      new Set(columns).size !== columns.length) {
    throw new Error('Delimited batches require a nonempty array of unique column names.');
  }
}

export function writeCsvColumns(value, columns, delimiter = ',') {
  validateCsvColumns(columns);
  return csvHeader(columns, delimiter) + collection(value).map((row) => csvRecord(row, columns, delimiter)).join('');
}

export function writeCsv(value, delimiter = ',') {
  const rows = collection(value);
  const keys = new Set();
  for (const row of rows) {
    if (!isRecord(row)) throw new Error('CSV output requires an array of objects.');
    for (const key of Object.keys(row)) keys.add(key);
  }
  const columns = [...keys];
  return columns.length ? csvHeader(columns, delimiter) + rows.map((row) => csvRecord(row, columns, delimiter)).join('') : '';
}
