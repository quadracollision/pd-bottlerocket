import { isRecord, jsonKey } from './data-json.mjs';

const unset = Symbol('unset first value');

export function prepareReducer(spec, context, compile) {
  if (!isRecord(spec) || !Object.hasOwn(spec, 'initial') || !Object.hasOwn(spec, 'step')) {
    throw new Error(`${context} requires initial and step fields.`);
  }
  return { initial: spec.initial, step: compile(spec.step) };
}

function prepareMeasure(name, spec, compile) {
  const context = `summarize measure ${name}`;
  if (!isRecord(spec) || !Object.hasOwn(spec, 'op')) {
    return { name, ...prepareReducer(spec, context, compile) };
  }
  const { op } = spec;
  const hasValue = Object.hasOwn(spec, 'value');
  if (!['count', 'count-distinct', 'first', 'last', 'sum', 'avg', 'min', 'max'].includes(op) ||
      Object.keys(spec).some((key) => key !== 'op' && key !== 'value')) {
    throw new Error(`${context} expects count, count-distinct, first, last, sum, avg, min, or max.`);
  }
  if (!hasValue && !['count', 'first', 'last'].includes(op)) {
    const requirement = op === 'count-distinct' ? 'count-distinct requires a value expression.' : 'Numeric aggregates require a value expression.';
    throw new Error(`${context}: ${requirement}`);
  }
  const read = hasValue ? compile(spec.value) : undefined;
  if (op === 'count') {
    return { name, initial: 0, step: (scope) => scope.acc + Number(!read || read({ ...scope, acc: null }) !== null) };
  }
  if (op === 'first' || op === 'last') {
    const select = read ? (scope) => read({ ...scope, acc: null }) : ({ item }) => item;
    if (op === 'last') return { name, initial: null, step: select };
    return { name, initial: unset, step: (scope) => scope.acc === unset ? select(scope) : scope.acc };
  }
  if (op === 'count-distinct') {
    return {
      name, initial: null,
      step(scope) {
        const value = read({ ...scope, acc: null });
        return { keys: scope.acc ?? new Set(), key: value === null ? undefined : jsonKey(value) };
      },
      commit({ keys, key }) {
        if (key !== undefined) keys.add(key);
        return keys;
      },
      finish: (keys) => keys.size,
    };
  }
  const measure = {
    sum: (acc, value) => (acc ?? 0) + value,
    min: (acc, value) => acc === null ? value : Math.min(acc, value),
    max: (acc, value) => acc === null ? value : Math.max(acc, value),
  }[op];
  function sample(scope) {
    const value = read({ ...scope, acc: null });
    if (value !== null && !Number.isFinite(value)) throw new Error(`${context} expects a finite number or null.`);
    return value;
  }
  if (op === 'avg') {
    return {
      name, initial: { count: 0, average: 0 },
      step(scope) {
        const value = sample(scope);
        if (value === null) return scope.acc;
        const { count, average } = scope.acc;
        const nextCount = count + 1;
        const updated = average + (value - average) / nextCount;
        return { count: nextCount, average: Number.isFinite(updated) ? updated :
          average * (count / nextCount) + value / nextCount };
      },
      finish: ({ count, average }) => count ? average : null,
    };
  }
  return {
    name, initial: null,
    step(scope) {
      const value = sample(scope);
      if (value === null) return scope.acc;
      const result = measure(scope.acc, value);
      if (!Number.isFinite(result)) throw new Error(`${context} exceeded the finite number range.`);
      return result;
    },
  };
}

export function updateSummary(groups, { by, measures }, scope) {
  const key = by(scope);
  const id = jsonKey(key);
  const group = groups.get(id);
  const values = measures.map(({ step, initial }, index) =>
    step({ ...scope, acc: group ? group.values[index] : initial }));
  // Apply in-place updates only after every measure has accepted the row.
  measures.forEach(({ commit }, index) => {
    if (commit) values[index] = commit(values[index]);
  });
  if (group) group.values = values;
  else groups.set(id, { key, values });
}

export function summaryRows(groups, measures) {
  return Array.from(groups.values(), ({ key, values }) => ({
    key,
    values: Object.fromEntries(measures.map(({ name, finish }, i) => [name, finish ? finish(values[i]) : values[i]])),
  }));
}

export function prepareSummary(spec, compile) {
  if (!isRecord(spec) || !Object.hasOwn(spec, 'by') || !isRecord(spec.measures) || !Object.keys(spec.measures).length) {
    throw new Error('summarize requires a by expression and a nonempty measures object.');
  }
  const measures = Object.entries(spec.measures).map(([name, measure]) => prepareMeasure(name, measure, compile));
  return { by: compile(spec.by), measures };
}

export function summarizeRows(rows, config, scope) {
  const groups = new Map();
  for (const [index, item] of rows.entries()) updateSummary(groups, config, scope(item, index));
  return summaryRows(groups, config.measures);
}
