import { collection, isRecord } from './data-json.mjs';
import { csvHeader, csvRecord, parseCsv, readCsvRecords, validateCsvColumns, writeCsv, writeCsvColumns } from './data-csv.mjs';

const formats = ['json', 'csv', 'tsv', 'jsonl', 'text', 'form'];
const delimiters = new Map([['comma', ','], ['tab', '\t'], ['semicolon', ';'], ['pipe', '|']]);

export function createDataDecoder(module) {
  const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8', { ignoreBOM: true }) : undefined;
  return (bytes) => decoder?.decode(bytes) ?? module.UTF8ArrayToString(bytes, 0, bytes.length, true);
}

export function parseJson(text) {
  return JSON.parse(text.replace(/^\uFEFF/, ''), (_, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('JSON numbers must be finite.');
    return value;
  });
}

function parseJsonLines(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, index) => readJsonLine(line, index + 1));
}

export function readJsonLine(text, lineNumber) {
  try {
    return parseJson(text);
  } catch (error) {
    throw new Error(`JSON Lines line ${lineNumber}: ${error.message}`);
  }
}

export function* readFileLines(fs, path, keepEndings = false) {
  const buffer = new Uint8Array(16384);
  const stream = fs.open(path, 'r');
  let fragments = [], length = 0;
  function finishLine(tail) {
    if (!length) return tail;
    const line = new Uint8Array(length + tail.length);
    let start = 0;
    for (const part of fragments) {
      line.set(part, start);
      start += part.length;
    }
    line.set(tail, start);
    fragments = [];
    length = 0;
    return line;
  }
  try {
    let size;
    while ((size = fs.read(stream, buffer, 0, buffer.length)) > 0) {
      let start = 0;
      for (let i = 0; i < size; i++) {
        if (buffer[i] !== 10) continue;
        const line = finishLine(buffer.subarray(start, keepEndings ? i + 1 : i));
        yield !keepEndings && line.at(-1) === 13 ? line.subarray(0, -1) : line;
        start = i + 1;
      }
      if (size > start) {
        fragments.push(buffer.slice(start, size));
        length += size - start;
      }
    }
    if (length) yield finishLine(buffer.subarray(0, 0));
  } finally {
    fs.close(stream);
  }
}

export function* readStreamRecords(fs, path, decode, format, delimiter) {
  const tabular = format === 'csv' || format === 'tsv';
  function* textLines() {
    for (const bytes of readFileLines(fs, path, tabular)) yield decode(bytes);
  }
  if (tabular) {
    yield* readCsvRecords(textLines(), format === 'tsv' ? '\t' : delimiters.get(delimiter));
  } else if (format === 'text') {
    yield* textLines();
  } else {
    let line = 0;
    for (const text of textLines()) yield readJsonLine(text, ++line);
  }
}

export function jsonFileFormat(path) {
  if (/\.(jsonl|ndjson)$/i.test(path)) return 'jsonl';
  if (/\.json$/i.test(path)) return 'json';
}

export function dataFileFormat(path, format, delimiter) {
  if (format !== undefined) return format;
  if (delimiter !== undefined || /\.csv$/i.test(path)) return 'csv';
  if (/\.tsv$/i.test(path)) return 'tsv';
  return jsonFileFormat(path) ?? 'json';
}

function readForm(text) {
  const decode = (value) => decodeURIComponent(value.replace(/\+/g, ' '));
  return text.replace(/^\?/, '').split('&').filter(Boolean).map((field, index) => {
    const separator = field.indexOf('=');
    const name = separator < 0 ? field : field.slice(0, separator);
    const value = separator < 0 ? '' : field.slice(separator + 1);
    try {
      return [decode(name), decode(value)];
    } catch (error) {
      throw new Error(`Invalid URL-encoded text in form field ${index + 1}.`, { cause: error });
    }
  });
}

function writeForm(value) {
  const encode = (part) => encodeURIComponent(part)
    .replace(/[!'()~]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
  return collection(value).map((pair, index) => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
      throw new Error(`Form field ${index + 1} needs a [string, string] pair.`);
    }
    try {
      return `${encode(pair[0])}=${encode(pair[1])}`;
    } catch (error) {
      throw new Error(`Invalid Unicode text in form field ${index + 1}.`, { cause: error });
    }
  }).join('&');
}

export function readDataFile(text, format, delimiter) {
  switch (format) {
    case 'csv': return parseCsv(text, delimiters.get(delimiter));
    case 'tsv': return parseCsv(text, '\t');
    case 'jsonl': return parseJsonLines(text);
    case 'text': return text;
    case 'form': return readForm(text);
    case 'json': return parseJson(text);
  }
  throw new Error(`Unknown data file format: ${format}.`);
}

export function writeDataFile(value, format, delimiter) {
  switch (format) {
    case 'csv': return writeCsv(value, delimiters.get(delimiter));
    case 'tsv': return writeCsv(value, '\t');
    case 'jsonl': return collection(value).map((item) => writeLine(item, 'jsonl')).join('');
    case 'text':
      if (typeof value !== 'string') throw new Error('Text output requires a string.');
      return value;
    case 'json': return JSON.stringify(value, null, 2) + '\n';
    case 'form': return writeForm(value);
  }
  throw new Error(`Unknown data file format: ${format}.`);
}

export function writeLine(value, format) {
  if (format === 'jsonl') return JSON.stringify(value) + '\n';
  if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error('Expected one text line without a line separator.');
  return value + '\n';
}

export function createStreamWriter(path, { format = jsonFileFormat(path) === 'jsonl' ? 'jsonl' : 'text', columns, delimiter }) {
  if (format === 'csv' || format === 'tsv') {
    const separator = format === 'tsv' ? '\t' : delimiters.get(delimiter);
    return { header: csvHeader(columns, separator), line: (row) => csvRecord(row, columns, separator) };
  }
  return { header: '', line: (value) => writeLine(value, format) };
}

export function validateDataFormat(format, delimiter) {
  if (format !== undefined && !formats.includes(format)) throw new Error(`Unknown data file format: ${format}.`);
  if (delimiter !== undefined) {
    if (!delimiters.has(delimiter)) throw new Error('Choose a comma, tab, semicolon, or pipe delimiter.');
    if (format !== undefined && format !== 'csv') throw new Error('A custom delimiter requires CSV format.');
  }
}

export function prepareTableEncoder(options) {
  if (!isRecord(options) || Object.keys(options).some((key) => !['format', 'delimiter'].includes(key))) {
    throw new Error('encode-table options accept format and delimiter.');
  }
  const { format = 'csv', delimiter } = options;
  if (format !== 'csv' && format !== 'tsv') throw new Error('encode-table expects csv or tsv format.');
  validateDataFormat(format, delimiter);
  const separator = format === 'tsv' ? '\t' : delimiters.get(delimiter);
  return (rows, columns) => writeCsvColumns(rows, columns, separator);
}

function fileOptions({ path, format, delimiter, columns, indexed }, allowEmpty = false) {
  if (typeof path !== 'string' || (!path && !allowEmpty) || /[\\\0]/.test(path)) {
    throw new Error('Expected a project file path.');
  }
  validateDataFormat(format, delimiter);
  if (indexed !== undefined && typeof indexed !== 'boolean') throw new Error('indexed must be a boolean.');
  return { path, format, delimiter, columns, indexed };
}

export function prepareFileConfig(spec, box) {
  if (typeof spec === 'string') return fileOptions({ path: spec });
  const fields = ['path', 'format', 'delimiter'];
  if (box === 'data/write-lines') fields.push('columns');
  if (box === 'data/read-lines') fields.push('indexed');
  if (!isRecord(spec) || Object.keys(spec).some((key) => !fields.includes(key))) {
    throw new Error(`Expected a file path or an object with path and optional ${fields.slice(1).join(', ')}.`);
  }
  return fileOptions(spec);
}

export function prepareFileArgs(args, box) {
  const options = {};
  let index = 0;
  while (index < args.length) {
    const flag = args[index];
    if (box === 'data/read-lines' && flag === '-indexed') {
      if (options.indexed) throw new Error('Duplicate file option: -indexed.');
      options.indexed = true;
      index++;
      continue;
    }
    if (box === 'data/write-lines' && flag === '-columns') {
      if (options.columns !== undefined) throw new Error('Duplicate file option: -columns.');
      const end = args.indexOf(')', index + 2);
      if (args[index + 1] !== '(' || end < index + 3) {
        throw new Error('-columns needs a parenthesized list of column names.');
      }
      options.columns = args.slice(index + 2, end);
      if (options.columns.includes('(')) throw new Error('-columns needs a single list of column names.');
      index = end + 1;
      continue;
    }
    if (index + 1 >= args.length || !['-format', '-delimiter'].includes(flag)) break;
    const option = flag.slice(1);
    if (Object.hasOwn(options, option)) throw new Error(`Duplicate file option: -${option}.`);
    options[option] = args[index + 1];
    index += 2;
  }
  const path = args.slice(index).join(' ');
  if (options.columns !== undefined) {
    if (!path) throw new Error('Expected an output path after the delimited file options.');
    options.format = dataFileFormat(path, options.format, options.delimiter);
  }
  return fileOptions({ ...options, path }, true);
}

export function lineFileOptions(options, box) {
  const { format, columns, delimiter } = options;
  if (format !== undefined && !['jsonl', 'text', 'csv', 'tsv'].includes(format)) {
    throw new Error(`${box} supports jsonl, text, csv, and tsv formats.`);
  }
  if (box === 'data/write-lines') {
    if (format === 'csv' || format === 'tsv') {
      validateCsvColumns(columns);
    } else if (columns !== undefined || delimiter !== undefined) {
      throw new Error('Choose csv or tsv format when setting batch columns or a delimiter.');
    }
  }
  return options;
}
