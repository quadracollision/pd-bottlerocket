import {
  childPointer, collection, compilePatch, diffJson, equal, getPath, hasPath, isRecord, jsonKey, own, pointerParts, setPath,
} from './data-json.mjs';
import { prepareTableEncoder, readDataFile, validateDataFormat, writeDataFile } from './data-files.mjs';
import { addTime, dateInZone, diffTime, floorTime, formatTime, parseTime } from './data-time.mjs';
import { prepareSummary, summarizeRows } from './data-summary.mjs';
import { indexRight, joinRows, prepareJoin } from './data-join.mjs';
import { pivotRows, preparePivot, unpivotRows } from './data-pivot.mjs';
import { compileDataShape, compileDataShapeIssues } from './flow-inputs.mjs';
export { collection, getPath, isRecord, pointerParts, setPath } from './data-json.mjs';

const recursionDepth = Symbol('recursion depth');
const maxRecursionDepth = 64;
const failedExpressions = new WeakMap();

export function scan(items, initial, step) {
  let accumulator = initial;
  return items.map((item, index) => {
    accumulator = step(item, index, accumulator);
    return accumulator;
  });
}

export function chunkSize(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Chunk size must be a positive safe integer.');
  return value;
}

export function chunkRows(value, size) {
  const rows = collection(value);
  const width = chunkSize(size);
  const chunks = [];
  for (let start = 0; start < rows.length; start += width) chunks.push(rows.slice(start, start + width));
  return chunks;
}

export function transformItems(value, operation, evaluate, scope) {
  const flatten = operation === 'flat-map';
  const method = flatten ? 'flatMap' : operation;
  return collection(value)[method]((item, index) => {
    try {
      const result = evaluate(scope(item, index));
      return flatten ? collection(result) : result;
    } catch (error) {
      throw new Error(`${operation} failed at index ${index}: ${error.message}`, { cause: error });
    }
  });
}

function record(value) {
  if (!isRecord(value)) throw new Error('Expected an object.');
  return value;
}

function mergeDeep(values) {
  const fields = new Map();
  for (const value of values) {
    for (const [key, next] of Object.entries(record(value))) {
      const previous = fields.get(key);
      fields.set(key, isRecord(previous) && isRecord(next) ? mergeDeep([previous, next]) : next);
    }
  }
  return Object.fromEntries(fields);
}

function numeric(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Expected a finite number.');
  return value;
}

function numericExtremum(value, compareNumbers) {
  let result = null;
  for (const entry of collection(value)) {
    if (entry === null) continue;
    const number = numeric(entry);
    result = result === null ? number : compareNumbers(result, number);
  }
  return result;
}

function clamp(value, minimum, maximum) {
  const number = numeric(value);
  const lower = numeric(minimum);
  const upper = numeric(maximum);
  if (lower > upper) throw new Error('clamp expects the minimum to be at most the maximum.');
  return Math.min(upper, Math.max(lower, number));
}

function text(value) {
  if (typeof value !== 'string') throw new Error('Expected a string.');
  return value;
}

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || Number.isFinite(value)) return type;
  if (isRecord(value)) return 'object';
  throw new Error('type-of expects a JSON value.');
}

export function compare(left, right) {
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  if (typeof left === 'number' && typeof right === 'number') return numeric(left) - numeric(right);
  if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : Number(left > right);
  throw new Error('Expected two numbers or two strings for comparison.');
}

export function prepareSort(spec, compile) {
  if (!isRecord(spec) || !Object.hasOwn(spec, 'keys')) {
    return [{ read: compile(spec), direction: 1, nullOrder: 1 }];
  }
  if (!Array.isArray(spec.keys) || !spec.keys.length || Object.keys(spec).some((key) => key !== 'keys')) {
    throw new Error('sort requires a nonempty keys array.');
  }
  return spec.keys.map((key, index) => {
    if (!isRecord(key) || !Object.hasOwn(key, 'by') ||
        Object.keys(key).some((name) => !['by', 'direction', 'nulls'].includes(name))) {
      throw new Error(`Invalid sort key ${index + 1}. Use by, direction, and nulls.`);
    }
    const { by, direction = 'asc', nulls = 'last' } = key;
    if (!['asc', 'desc'].includes(direction) || !['first', 'last'].includes(nulls)) {
      throw new Error(`Invalid sort key ${index + 1}. Direction must be asc or desc and nulls must be first or last.`);
    }
    return {
      read: compile(by),
      direction: direction === 'asc' ? 1 : -1,
      nullOrder: nulls === 'last' ? 1 : -1,
    };
  });
}

export function sortRows(value, keys, scope) {
  const rows = collection(value).map((item, index) => {
    const rowScope = scope(item, index);
    return { item, values: keys.map(({ read }) => read(rowScope)) };
  });
  rows.sort((left, right) => {
    for (const [index, { direction, nullOrder }] of keys.entries()) {
      const a = left.values[index], b = right.values[index];
      const order = compare(a, b);
      if (order) return order * (a === null || b === null ? nullOrder : direction);
    }
    return 0;
  });
  return rows.map(({ item }) => item);
}

function firstRows(value, read, scope) {
  const rows = new Map();
  for (const [index, item] of collection(value).entries()) {
    const key = jsonKey(read(scope(item, index)));
    if (!rows.has(key)) rows.set(key, item);
  }
  return rows;
}

export function uniqueRows(value, read, scope) {
  return [...firstRows(value, read, scope).values()];
}

export function groupRows(value, by, scope) {
  const groups = new Map();
  for (const [index, item] of collection(value).entries()) {
    const key = by(scope(item, index));
    const id = jsonKey(key);
    const group = groups.get(id);
    if (group) group.items.push(item);
    else groups.set(id, { key, items: [item] });
  }
  return [...groups.values()];
}

export function partitionRows(value, predicate, scope) {
  const matched = [];
  const unmatched = [];
  for (const [index, item] of collection(value).entries()) {
    const target = predicate(scope(item, index)) ? matched : unmatched;
    target.push(item);
  }
  return { matched, unmatched };
}

export function indexRows(value, by, readValue, scope) {
  const indexByKey = new Map();
  for (const [index, item] of collection(value).entries()) {
    const rowScope = scope(item, index);
    const key = by(rowScope);
    if (typeof key !== 'string') throw new Error(`index-by expects a string key at index ${index}.`);
    if (indexByKey.has(key)) throw new Error(`index-by found duplicate key ${JSON.stringify(key)} at index ${index}.`);
    indexByKey.set(key, readValue ? readValue(rowScope) : item);
  }
  return Object.fromEntries(indexByKey);
}

function fromEntries(value) {
  return Object.fromEntries(collection(value).map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new Error(`from-entries expects a [string, value] pair at index ${index}.`);
    }
    return entry;
  }));
}

function pickFields(value, keys) {
  const fields = record(value);
  return Object.fromEntries(collection(keys).map(text)
    .filter((key) => Object.hasOwn(fields, key)).map((key) => [key, fields[key]]));
}

function omitFields(value, keys) {
  const fields = Object.entries(record(value));
  const excluded = new Set(collection(keys).map(text));
  return Object.fromEntries(fields.filter(([key]) => !excluded.has(key)));
}

function renameFields(value, mapping) {
  const fields = Object.entries(record(value));
  const names = new Map(Object.entries(record(mapping)).map(([key, name]) => [key, text(name)]));
  const result = new Map();
  for (const [key, field] of fields) {
    const name = names.get(key) ?? key;
    if (result.has(name)) throw new Error(`rename-keys would create duplicate field ${JSON.stringify(name)}.`);
    result.set(name, field);
  }
  return Object.fromEntries(result);
}

function walkDocument(value, transform, withPath) {
  const stack = [{ value, index: 0, path: '', next: 0 }];
  const ancestors = new Set();
  while (stack.length) {
    const node = stack.at(-1);
    if (!node.children && node.value !== null && typeof node.value === 'object') {
      if (ancestors.has(node.value)) throw new Error('walk expects an acyclic JSON document.');
      ancestors.add(node.value);
      node.children = Array.isArray(node.value) ? Array.from(node.value, (item, index) => [index, item]) :
        Object.entries(node.value);
    }
    if (node.children && node.next < node.children.length) {
      const index = node.next++;
      const [key, value] = node.children[index];
      stack.push({ value, index, path: withPath ? childPointer(node.path, key) : '', next: 0 });
      continue;
    }
    let item = node.value;
    if (node.children) {
      ancestors.delete(node.value);
      item = Array.isArray(node.value) ? node.children.map(([, value]) => value) : Object.fromEntries(node.children);
    }
    const output = transform(item, node.index, node.path);
    stack.pop();
    const parent = stack.at(-1);
    if (!parent) return output;
    parent.children[parent.next - 1][1] = output;
  }
}

function range(start, stop, step = 1) {
  if (stop === undefined) {
    stop = start;
    start = 0;
  }
  if (![start, stop, step].every(Number.isSafeInteger) || step === 0) {
    throw new Error('range expects safe integer bounds and a nonzero safe integer step.');
  }
  const distance = (BigInt(stop) - BigInt(start)) * BigInt(Math.sign(step));
  if (distance <= 0n) return [];
  const stride = BigInt(Math.abs(step));
  const length = (distance + stride - 1n) / stride;
  if (length > 1_000_000n) throw new Error('range can produce at most 1,000,000 items.');
  const result = new Array(Number(length));
  for (let index = 0, value = start; index < result.length; index++, value += step) result[index] = value;
  return result;
}

function slice(value, start, end) {
  if (!Number.isSafeInteger(start) || (end !== undefined && !Number.isSafeInteger(end))) {
    throw new Error('slice expects safe integer offsets.');
  }
  if (typeof value === 'string') return value.slice(start, end);
  return collection(value).slice(start, end);
}

const binary = new Map([
  ['+', (a, b) => numeric(numeric(a) + numeric(b))],
  ['-', (a, b) => numeric(numeric(a) - numeric(b))],
  ['*', (a, b) => numeric(numeric(a) * numeric(b))],
  ['/', (a, b) => numeric(numeric(a) / numeric(b))],
  ['%', (a, b) => numeric(numeric(a) % numeric(b))],
  ['pow', (a, b) => numeric(numeric(a) ** numeric(b))],
  ['==', equal], ['!=', (a, b) => !equal(a, b)],
  ['<', (a, b) => compare(a, b) < 0], ['<=', (a, b) => compare(a, b) <= 0],
  ['>', (a, b) => compare(a, b) > 0], ['>=', (a, b) => compare(a, b) >= 0],
  ['at', (value, key) => own(value, key) ? value[key] : null],
  ['has', own],
  ['pick', pickFields],
  ['omit', omitFields],
  ['rename-keys', renameFields],
  ['patch', (value, operations) => compilePatch(operations)(value)],
  ['diff', diffJson],
  ['time-floor', floorTime],
  ['split', (value, separator) => text(value).split(text(separator))],
  ['join', (values, separator) => collection(values).map(text).join(text(separator))],
  ['contains', (value, member) => typeof value === 'string'
    ? value.includes(text(member)) : collection(value).some((item) => equal(item, member))],
]);

const unary = new Map([
  ['abs', (value) => Math.abs(numeric(value))],
  ['floor', (value) => Math.floor(numeric(value)) + 0],
  ['ceil', (value) => Math.ceil(numeric(value)) + 0],
  ['trunc', (value) => Math.trunc(numeric(value)) + 0],
  ['round', (value) => Math.round(numeric(value)) + 0],
  ['sqrt', (value) => numeric(Math.sqrt(numeric(value)))],
  ['min', (value) => numericExtremum(value, Math.min)],
  ['max', (value) => numericExtremum(value, Math.max)],
  ['not', (value) => !value], ['trim', (value) => text(value).trim()],
  ['lower', (value) => text(value).toLowerCase()], ['upper', (value) => text(value).toUpperCase()],
  ['number', (value) => typeof value === 'number' ? numeric(value) :
    numeric(text(value).trim() ? Number(value) : NaN)],
  ['string', (value) => typeof value === 'string' ? value : JSON.stringify(value)],
  ['length', (value) => typeof value === 'string' || Array.isArray(value)
    ? value.length : Object.keys(record(value)).length],
  ['keys', (value) => Object.keys(record(value))],
  ['values', (value) => Object.values(record(value))],
  ['entries', (value) => Object.entries(record(value))],
  ['from-entries', fromEntries],
  ['type-of', jsonType],
  ['unpivot', unpivotRows],
  ['timestamp', parseTime], ['iso-time', formatTime],
  ['fail', (value) => { throw new Error(text(value)); }],
]);

const ternary = new Map([['clamp', clamp], ['time-add', addTime], ['time-diff', diffTime]]);

function arity(name, args, count) {
  if (args.length !== count) throw new Error(`${name} expects ${count} operand(s).`);
}

function variableName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
    throw new Error(`Invalid expression variable: ${String(name)}`);
  }
  return name;
}

function compilePointer(spec, operand) {
  if (Array.isArray(spec)) {
    const read = operand(spec);
    return (scope) => pointerParts(read(scope));
  }
  const parts = pointerParts(spec);
  return () => parts;
}

function matchRecord(text, index, captures, groups) {
  return {
    text, index,
    captures: captures.map((value) => value ?? null),
    groups: Object.fromEntries(Object.entries(groups ?? {}).map(([key, value]) => [key, value ?? null])),
  };
}

function regexMatchRecord(match) {
  return match ? matchRecord(match[0], match.index, match.slice(1), match.groups) : null;
}

export function compileExpression(spec, resolveFunction, resolveShape) {
  return compile(spec, new Set(), new Map(), { resolveFunction, resolveShape });
}

export function compileFunction(parameters, spec, resolveFunction, resolveShape) {
  if (!Array.isArray(parameters) || new Set(parameters).size !== parameters.length) {
    throw new Error('Expected unique function parameter names.');
  }
  const names = parameters.map(variableName);
  const evaluate = compile(spec, new Set(names), new Map(), { resolveFunction, resolveShape });
  return (values) => evaluate({
    item: null, root: null, index: 0, acc: null,
    variables: Object.fromEntries(names.map((name, index) => [name, values[index]])),
  });
}

export function expressionErrorPointer(error, settings, source, pointer) {
  const failed = failedExpressions.get(error);
  if (!failed) return;
  function find(value, original, path) {
    if (value === failed) return path;
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const declared = own(original, key);
      const result = find(child, declared ? original[key] : undefined, declared ? childPointer(path, key) : path);
      if (result !== undefined) return result;
    }
  }
  return find(settings, source, pointer);
}

function compile(spec, bindings, functions, resolvers) {
  if (!Array.isArray(spec)) return () => spec;
  try {
    return compileOperator(spec, bindings, functions, resolvers);
  } catch (error) {
    if (error instanceof Error && !failedExpressions.has(error)) failedExpressions.set(error, spec);
    throw error;
  }
}

function compileOperator(spec, bindings, functions, resolvers) {
  const [op, ...args] = spec;
  const operand = (expr) => compile(expr, bindings, functions, resolvers);
  const apply = unary.get(op) ?? binary.get(op) ?? ternary.get(op);
  if (apply) {
    arity(op, args, ternary.has(op) ? 3 : binary.has(op) ? 2 : 1);
    const parameters = args.map(operand);
    return (scope) => apply(...parameters.map((read) => read(scope)));
  }
  switch (op) {
    case 'item':
    case 'root':
    case 'index':
    case 'acc':
      arity(op, args, 0);
      return (scope) => scope[op];
    case 'literal':
      arity(op, args, 1);
      return () => args[0];
    case 'let': {
      arity(op, args, 2);
      const definitions = Object.entries(record(args[0]));
      const bodyBindings = new Set(bindings);
      const values = definitions.map(([name, expression]) => {
        bodyBindings.add(variableName(name));
        return [name, operand(expression)];
      });
      const body = compile(args[1], bodyBindings, functions, resolvers);
      return (scope) => {
        const variables = Object.fromEntries(values.map(([name, read]) => [name, read(scope)]));
        return body({ ...scope, variables: { ...scope.variables, ...variables } });
      };
    }
    case 'var': {
      arity(op, args, 1);
      const [name] = args;
      if (!bindings.has(name)) throw new Error(`Unknown expression variable: ${String(name)}`);
      return (scope) => scope.variables[name];
    }
    case 'let-fn':
    case 'let-rec': {
      const recursive = op === 'let-rec';
      arity(op, args, recursive ? 5 : 4);
      const [nameSpec, params] = args;
      const name = variableName(nameSpec);
      if (!Array.isArray(params) || new Set(params).size !== params.length) {
        throw new Error(`Function ${name} requires an array of unique parameter names.`);
      }
      const limit = recursive ? args[2] : undefined;
      if (recursive && (!Number.isSafeInteger(limit) || limit < 0)) {
        throw new Error('let-rec expects a nonnegative safe integer call limit.');
      }
      const parameters = params.map(variableName);
      const slot = Symbol(name);
      const fn = { slot, parameters, limit };
      const available = new Map(functions).set(name, fn);
      fn.evaluate = compile(args.at(-2), new Set([...bindings, ...parameters]), recursive ? available : functions, resolvers);
      const body = compile(args.at(-1), bindings, available, resolvers);
      return (scope) => {
        const captured = { scope, calls: 0 };
        const frame = { ...scope, functions: { ...scope.functions, [slot]: captured } };
        if (recursive) captured.scope = frame;
        return body(frame);
      };
    }
    case 'call': {
      const [name, ...operands] = args;
      const local = functions.get(name);
      const definition = local ?? resolvers.resolveFunction?.(name);
      if (!definition) throw new Error(`Unknown expression function: ${String(name)}`);
      const { slot, parameters, limit } = definition;
      arity(name, operands, parameters.length);
      const values = operands.map(operand);
      if (!local) return (scope) => definition.evaluate(values.map((read) => read(scope)));
      return (scope) => {
        const captured = scope.functions[slot];
        const bound = Object.fromEntries(parameters.map((parameter, index) => [parameter, values[index](scope)]));
        let depth = scope[recursionDepth] ?? 0;
        if (limit !== undefined) {
          if (captured.calls >= limit) throw new Error(`Function ${name} exceeded its limit of ${limit} calls.`);
          if (depth >= maxRecursionDepth) throw new Error(`Function ${name} exceeded the maximum depth of ${maxRecursionDepth} recursive calls.`);
          captured.calls++;
          depth++;
        }
        return definition.evaluate({
          ...captured.scope, [recursionDepth]: depth, variables: { ...captured.scope.variables, ...bound },
        });
      };
    }
    case 'pointer': {
      const parts = args.map(operand);
      return (scope) => {
        let pointer = '';
        for (const part of parts) {
          const key = part(scope);
          if (typeof key !== 'string' && !(Number.isSafeInteger(key) && key >= 0)) {
            throw new Error('pointer expects strings or nonnegative safe integer indexes.');
          }
          pointer = childPointer(pointer, key);
        }
        return pointer;
      };
    }
    case 'get': {
      if (args.length < 1 || args.length > 2) throw new Error('get expects a pointer and optionally a value.');
      const parts = compilePointer(args.at(-1), operand);
      const read = args.length === 1 ? (scope) => scope.item : operand(args[0]);
      return (scope) => getPath(read(scope), parts(scope));
    }
    case 'has-path': {
      arity(op, args, 2);
      const read = operand(args[0]);
      const parts = compilePointer(args[1], operand);
      return (scope) => hasPath(read(scope), parts(scope));
    }
    case 'set-path': {
      arity(op, args, 3);
      const read = operand(args[0]);
      const parts = compilePointer(args[1], operand);
      const value = operand(args[2]);
      return (scope) => setPath(read(scope), parts(scope), value(scope));
    }
    case 'shape-errors':
    case 'matches-shape': {
      arity(op, args, 2);
      const read = operand(args[0]);
      const shape = resolvers.resolveShape ? resolvers.resolveShape(spec) : args[1];
      if (op === 'shape-errors') {
        const check = compileDataShapeIssues(shape);
        return (scope) => check(read(scope));
      }
      const validate = compileDataShape(shape);
      return (scope) => {
        const value = read(scope);
        try {
          validate(value);
          return true;
        } catch {
          return false;
        }
      };
    }
    case 'decode-text':
    case 'encode-text': {
      if (args.length < 2 || args.length > 3) throw new Error(`${op} expects a value, a format, and an optional delimiter.`);
      const [source, format, delimiter] = args;
      validateDataFormat(text(format), delimiter);
      const read = operand(source);
      return op === 'decode-text' ? (scope) => readDataFile(text(read(scope)), format, delimiter) :
        (scope) => writeDataFile(read(scope), format, delimiter);
    }
    case 'encode-table': {
      if (args.length < 2 || args.length > 3) {
        throw new Error('encode-table expects a row array, a column array, and optional settings.');
      }
      const [rows, columns] = args.slice(0, 2).map(operand);
      const encode = prepareTableEncoder(args.length === 3 ? args[2] : {});
      return (scope) => encode(rows(scope), columns(scope));
    }
    case 'match':
    case 'match-all':
    case 'replace-with':
    case 'replace': {
      const replacing = op === 'replace' || op === 'replace-with';
      const minimum = replacing ? 3 : 2;
      if (args.length < minimum || args.length > minimum + 1) {
        throw new Error(`${op} expects ${minimum} operands and optional regular expression flags.`);
      }
      const [source, pattern] = args;
      const read = operand(source);
      const flags = args.length === minimum ? '' : text(args[minimum]);
      const regex = new RegExp(text(pattern), op === 'match-all' && !flags.includes('g') ? flags + 'g' : flags);
      if (op === 'replace-with') {
        const replacement = operand(args[2]);
        return (scope) => {
          const input = text(read(scope));
          regex.lastIndex = 0;
          let index = 0;
          return input.replace(regex, (matched, ...captures) => {
            const groups = typeof captures.at(-1) === 'object' ? captures.pop() : undefined;
            captures.pop(); // The full source string precedes the optional named groups.
            const offset = captures.pop();
            const item = matchRecord(matched, offset, captures, groups);
            return text(replacement({ ...scope, item, index: index++ }));
          });
        };
      }
      if (replacing) {
        const replacement = operand(args[2]);
        return (scope) => {
          regex.lastIndex = 0;
          return text(read(scope)).replace(regex, text(replacement(scope)));
        };
      }
      return (scope) => {
        regex.lastIndex = 0;
        const input = text(read(scope));
        return op === 'match-all' ? Array.from(input.matchAll(regex), regexMatchRecord) : regexMatchRecord(regex.exec(input));
      };
    }
    case 'normalize': {
      if (args.length < 1 || args.length > 2) throw new Error('normalize expects text and optionally a Unicode form.');
      const [source, form = 'NFC'] = args;
      if (!['NFC', 'NFD', 'NFKC', 'NFKD'].includes(form)) throw new Error(`Unknown Unicode form: ${String(form)}.`);
      const read = operand(source);
      return (scope) => text(read(scope)).normalize(form);
    }
    case 'if': {
      arity(op, args, 3);
      const [condition, yes, no] = args.map(operand);
      return (scope) => condition(scope) ? yes(scope) : no(scope);
    }
    case 'cond': {
      arity(op, args, 2);
      const [clauses, fallbackSpec] = args;
      if (!Array.isArray(clauses)) throw new Error('cond expects an array of [condition, result] pairs.');
      const cases = clauses.map((clause, index) => {
        if (!Array.isArray(clause) || clause.length !== 2) {
          throw new Error(`cond clause ${index + 1} needs a [condition, result] pair.`);
        }
        return clause.map(operand);
      });
      const fallback = operand(fallbackSpec);
      return (scope) => {
        for (const [condition, result] of cases) {
          if (condition(scope)) return result(scope);
        }
        return fallback(scope);
      };
    }
    case 'try': {
      if (args.length < 2 || args.length > 3) throw new Error('try expects an expression, optional error name, and fallback.');
      const attempt = operand(args[0]);
      const fallbackSpec = args.at(-1);
      const name = args.length === 3 ? variableName(args[1]) : undefined;
      const fallback = name === undefined ? operand(fallbackSpec) :
        compile(fallbackSpec, new Set([...bindings, name]), functions, resolvers);
      return (scope) => {
        try {
          return attempt(scope);
        } catch (error) {
          const context = name === undefined ? scope :
            { ...scope, variables: { ...scope.variables, [name]: error.message } };
          return fallback(context);
        }
      };
    }
    case 'and':
    case 'or': {
      const operands = args.map(operand);
      return op === 'and' ? (scope) => operands.every((read) => read(scope)) :
        (scope) => operands.some((read) => read(scope));
    }
    case 'coalesce': {
      const operands = args.map(operand);
      return (scope) => {
        for (const read of operands) {
          const value = read(scope);
          if (value !== null) return value;
        }
        return null;
      };
    }
    case 'date-in-zone': {
      if (args.length < 1 || args.length > 2) throw new Error('date-in-zone expects a timestamp and an optional time zone.');
      const [read, zone] = args.map(operand);
      return (scope) => dateInZone(read(scope), zone?.(scope));
    }
    case 'range':
    case 'slice': {
      const minimum = op === 'range' ? 1 : 2;
      if (args.length < minimum || args.length > 3) {
        throw new Error(`${op} expects ${minimum} to 3 operands.`);
      }
      const operands = args.map(operand);
      const operation = op === 'range' ? range : slice;
      return (scope) => operation(...operands.map((read) => read(scope)));
    }
    case 'chunk': {
      arity(op, args, 2);
      const [source, size] = args.map(operand);
      return (scope) => chunkRows(source(scope), size(scope));
    }
    case 'zip': {
      if (args.length < 2) throw new Error('zip expects at least two array expressions.');
      const operands = args.map(operand);
      return (scope) => {
        const columns = operands.map((read) => collection(read(scope)));
        const [first, ...rest] = columns;
        if (rest.some(({ length }) => length !== first.length)) throw new Error('zip expects arrays of equal length.');
        return first.map((_, index) => columns.map((column) => column[index]));
      };
    }
    case 'object': {
      arity(op, args, 1);
      const fields = Object.entries(record(args[0])).map(([key, expr]) => [key, operand(expr)]);
      return (scope) => Object.fromEntries(fields.map(([key, read]) => [key, read(scope)]));
    }
    case 'array':
    case 'concat':
    case 'deep-merge':
    case 'merge': {
      const operands = args.map(operand);
      return (scope) => {
        const values = operands.map((read) => read(scope));
        if (op === 'concat') return values.map(text).join('');
        if (op === 'merge') return Object.fromEntries(values.flatMap((value) => Object.entries(record(value))));
        if (op === 'deep-merge') return mergeDeep(values);
        return values;
      };
    }
    case 'map':
    case 'filter':
    case 'some':
    case 'every':
    case 'flat-map': {
      arity(op, args, 2);
      const [source, itemExpression] = args.map(operand);
      return (scope) => transformItems(source(scope), op, itemExpression, (item, index) => ({ ...scope, item, index }));
    }
    case 'find':
    case 'find-index': {
      arity(op, args, 2);
      const [source, predicate] = args.map(operand);
      return (scope) => {
        const items = collection(source(scope));
        const index = items.findIndex((item, index) => predicate({ ...scope, item, index }));
        if (index < 0) return null;
        return op === 'find' ? items[index] : index;
      };
    }
    case 'partition': {
      arity(op, args, 2);
      const [source, predicate] = args.map(operand);
      return (scope) => partitionRows(source(scope), predicate, (item, index) => ({ ...scope, item, index }));
    }
    case 'union':
    case 'intersection':
    case 'difference': {
      if (args.length < 2 || args.length > 3) {
        throw new Error(`${op} expects two array expressions and an optional key expression.`);
      }
      const [left, right, key] = args.map(operand);
      const read = key ?? (({ item }) => item);
      return (scope) => {
        const rowScope = (item, index) => ({ ...scope, item, index });
        const first = firstRows(left(scope), read, rowScope);
        const second = firstRows(right(scope), read, rowScope);
        if (op === 'union') {
          for (const [id, row] of second) {
            if (!first.has(id)) first.set(id, row);
          }
          return [...first.values()];
        }
        const matching = op === 'intersection';
        return [...first].filter(([id]) => second.has(id) === matching).map(([, row]) => row);
      };
    }
    case 'group-by': {
      arity(op, args, 2);
      const [source, by] = args.map(operand);
      return (scope) => groupRows(source(scope), by, (item, index) => ({ ...scope, item, index }));
    }
    case 'index-by': {
      if (args.length < 2 || args.length > 3) {
        throw new Error('index-by expects an array expression, a key expression, and an optional value expression.');
      }
      const [source, by, readValue] = args.map(operand);
      return (scope) => indexRows(source(scope), by, readValue, (item, index) => ({ ...scope, item, index }));
    }
    case 'walk': {
      if (args.length < 2 || args.length > 3) throw new Error('walk expects a document, an optional path name, and a transform.');
      const source = operand(args[0]);
      const name = args.length === 3 ? variableName(args[1]) : undefined;
      const visit = name === undefined ? operand(args.at(-1)) :
        compile(args.at(-1), new Set([...bindings, name]), functions, resolvers);
      return (scope) => walkDocument(source(scope), (item, index, path) => visit({
        ...scope, item, index,
        variables: name === undefined ? scope.variables : { ...scope.variables, [name]: path },
      }), name !== undefined);
    }
    case 'sort':
    case 'unique': {
      if (args.length < 1 || args.length > 2) throw new Error(`${op} expects an array expression and an optional key.`);
      const source = operand(args[0]);
      const key = args.length === 2 ? args[1] : ['item'];
      const selection = op === 'sort' ? prepareSort(key, operand) : operand(key);
      const transform = op === 'sort' ? sortRows : uniqueRows;
      return (scope) => transform(source(scope), selection, (item, index) => ({ ...scope, item, index }));
    }
    case 'summarize': {
      arity(op, args, 2);
      const source = operand(args[0]);
      const config = prepareSummary(args[1], operand);
      return (scope) => summarizeRows(collection(source(scope)), config, (item, index) => ({ ...scope, item, index }));
    }
    case 'pivot': {
      arity(op, args, 2);
      const source = operand(args[0]);
      const config = preparePivot(args[1], operand);
      return (scope) => pivotRows(source(scope), config, (item, index) => ({ ...scope, item, index }));
    }
    case 'join-rows': {
      arity(op, args, 3);
      const left = operand(args[0]);
      const right = operand(args[1]);
      const config = prepareJoin(args[2], operand);
      return (scope) => {
        const leftRows = collection(left(scope));
        const rightRows = collection(right(scope));
        return joinRows(leftRows, indexRight(rightRows, config, scope), config, scope);
      };
    }
    case 'reduce': {
      arity(op, args, 3);
      const [source, initial, step] = args.map(operand);
      return (scope) => collection(source(scope)).reduce((acc, item, index) =>
        step({ ...scope, item, index, acc }), initial(scope));
    }
    case 'scan': {
      arity(op, args, 3);
      const [source, initial, step] = args.map(operand);
      return (scope) => scan(collection(source(scope)), initial(scope), (item, index, acc) =>
        step({ ...scope, item, index, acc }));
    }
    case 'while': {
      arity(op, args, 4);
      const [limit, initialSpec, testSpec, stepSpec] = args;
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new Error('while expects a nonnegative safe integer limit.');
      }
      const initial = operand(initialSpec);
      const test = operand(testSpec);
      const step = operand(stepSpec);
      return (scope) => {
        const iteration = { ...scope, acc: initial(scope), index: 0 };
        while (test(iteration)) {
          if (iteration.index === limit) throw new Error(`while exceeded its limit of ${limit} iterations.`);
          iteration.acc = step(iteration);
          iteration.index++;
        }
        return iteration.acc;
      };
    }
    default:
      throw new Error(`Unknown data expression: ${String(op)}`);
  }
}
