import { isRecord, jsonKey } from './data-json.mjs';

export function prepareJoin(spec, compile) {
  if (!isRecord(spec) || !Object.hasOwn(spec, 'left') || !Object.hasOwn(spec, 'right')) {
    throw new Error('join requires left and right key expressions.');
  }
  const mode = spec.mode ?? 'inner';
  if (!['inner', 'left', 'right', 'full', 'semi', 'anti'].includes(mode)) {
    throw new Error('join mode must be inner, left, right, full, semi, or anti.');
  }
  const { cardinality = 'many-to-many' } = spec;
  if (!['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'].includes(cardinality)) {
    throw new Error('join cardinality must be one-to-one, one-to-many, many-to-one, or many-to-many.');
  }
  return {
    left: compile(spec.left), right: compile(spec.right), mode,
    uniqueLeft: cardinality.startsWith('one'), uniqueRight: cardinality.endsWith('one'),
  };
}

function containsNull(value) {
  return value === null || (typeof value === 'object' && Object.values(value).some(containsNull));
}

function joinKey(expression, item, index, rows, scope) {
  const key = expression(scope ? { ...scope, item, index } : { item, index, root: rows, acc: null });
  return containsNull(key) ? null : jsonKey(key);
}

function duplicateKey(side, key, index, firstIndex) {
  return new Error(`Join requires unique ${side} keys. Duplicate key ${key} at index ${index} first appeared at index ${firstIndex}.`);
}

export function indexRight(rows, config, scope) {
  const keys = new Map();
  rows.forEach((row, index) => {
    const key = joinKey(config.right, row, index, rows, scope);
    if (key === null) return;
    const existing = keys.get(key);
    if (existing) {
      if (config.uniqueRight) throw duplicateKey('right', key, index, existing[0]);
      existing.push(index);
    } else keys.set(key, [index]);
  });
  return { rows, config, keys };
}

export function joinRows(leftRows, rightTable, { left, mode, uniqueLeft }, scope) {
  const firstLeftIndex = uniqueLeft ? new Map() : undefined;
  function leftKey(row, index) {
    const key = joinKey(left, row, index, leftRows, scope);
    if (firstLeftIndex && key !== null) {
      const firstIndex = firstLeftIndex.get(key);
      if (firstIndex !== undefined) throw duplicateKey('left', key, index, firstIndex);
      firstLeftIndex.set(key, index);
    }
    return key;
  }
  if (mode === 'semi' || mode === 'anti') {
    const keepMatches = mode === 'semi';
    return leftRows.filter((row, index) => rightTable.keys.has(leftKey(row, index)) === keepMatches);
  }
  const keepLeft = mode === 'left' || mode === 'full';
  const matchedRight = mode === 'right' || mode === 'full' ? new Set() : undefined;
  const result = [];
  leftRows.forEach((row, index) => {
    const matches = rightTable.keys.get(leftKey(row, index));
    if (matches) {
      for (const rowIndex of matches) {
        result.push({ left: row, right: rightTable.rows[rowIndex] });
        matchedRight?.add(rowIndex);
      }
    } else if (keepLeft) {
      result.push({ left: row, right: null });
    }
  });
  if (matchedRight) {
    rightTable.rows.forEach((row, index) => {
      if (!matchedRight.has(index)) result.push({ left: null, right: row });
    });
  }
  return result;
}
