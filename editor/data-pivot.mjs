import { collection, isRecord, jsonKey } from './data-json.mjs';

export function preparePivot(spec, compile) {
  const fields = ['by', 'column', 'value'];
  if (!isRecord(spec) || Object.keys(spec).length !== fields.length ||
      fields.some((field) => !Object.hasOwn(spec, field))) {
    throw new Error('pivot expects by, column, and value expressions.');
  }
  return Object.fromEntries(fields.map((field) => [field, compile(spec[field])]));
}

export function pivotRows(value, config, scope) {
  const columns = new Set();
  const rows = new Map();
  for (const [index, item] of collection(value).entries()) {
    const rowScope = scope(item, index);
    const key = config.by(rowScope);
    const column = config.column(rowScope);
    if (typeof column !== 'string') throw new Error(`pivot expects a string column name at index ${index}.`);
    const id = jsonKey(key);
    let row = rows.get(id);
    if (!row) {
      row = { key, values: new Map() };
      rows.set(id, row);
    }
    if (row.values.has(column)) {
      throw new Error(`pivot found a duplicate cell for column ${JSON.stringify(column)} at index ${index}.`);
    }
    columns.add(column);
    row.values.set(column, config.value(rowScope));
  }
  return {
    columns: [...columns],
    rows: Array.from(rows.values(), ({ key, values }) => ({ key, values: Object.fromEntries(values) })),
  };
}

export function unpivotRows(table) {
  if (!isRecord(table) || !Array.isArray(table.columns) || !Array.isArray(table.rows)) {
    throw new Error('unpivot expects a table with columns and rows arrays.');
  }
  const columnOrder = new Map();
  for (const [index, column] of table.columns.entries()) {
    if (typeof column !== 'string' || columnOrder.has(column)) {
      throw new Error(`unpivot expects a unique string column name at index ${index}.`);
    }
    columnOrder.set(column, index);
  }
  const keys = new Set();
  const result = [];
  for (const [index, row] of table.rows.entries()) {
    if (!isRecord(row) || !Object.hasOwn(row, 'key') || !isRecord(row.values)) {
      throw new Error(`unpivot expects a key and values object at row index ${index}.`);
    }
    const id = jsonKey(row.key);
    if (keys.has(id)) throw new Error(`unpivot found a duplicate key at row index ${index}.`);
    keys.add(id);
    const entries = Object.entries(row.values);
    for (const [column] of entries) {
      if (!columnOrder.has(column)) {
        throw new Error(`unpivot found undeclared column ${JSON.stringify(column)} at row index ${index}.`);
      }
    }
    entries.sort(([left], [right]) => columnOrder.get(left) - columnOrder.get(right));
    for (const [column, value] of entries) result.push({ key: row.key, column, value });
  }
  return result;
}
