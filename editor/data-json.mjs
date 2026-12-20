export const own = (object, key) => object !== null && typeof object === 'object' &&
  (!Array.isArray(object) || /^(?:0|[1-9]\d*)$/.test(key)) && Object.hasOwn(object, key);

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function collection(value) {
  if (!Array.isArray(value)) throw new Error('Expected an array.');
  return value;
}

export function pointerParts(path) {
  if (path === '') return [];
  if (typeof path !== 'string' || !path.startsWith('/') || /~(?![01])/.test(path)) {
    throw new Error('Expected a JSON Pointer such as /person/name.');
  }
  return path.slice(1).split('/').map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export function childPointer(path, key) {
  return path + '/' + String(key).replace(/~/g, '~0').replace(/\//g, '~1');
}

const missingPath = Symbol('missing JSON path');

function resolvePath(value, parts) {
  for (const part of parts) {
    if (!own(value, part)) return missingPath;
    value = value[part];
  }
  return value;
}

export function getPath(value, parts) {
  const result = resolvePath(value, parts);
  return result === missingPath ? null : result;
}

export function hasPath(value, parts) {
  return resolvePath(value, parts) !== missingPath;
}

export function setPath(value, parts, replacement, depth = 0) {
  if (depth === parts.length) return replacement;
  const key = parts[depth];
  if (Array.isArray(value)) {
    const index = key === '-' ? value.length : Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index > value.length ||
        (key !== '-' && String(index) !== key)) {
      throw new Error(`Invalid array index: ${key}`);
    }
    const copy = value.slice();
    copy[index] = setPath(copy[index] ?? null, parts, replacement, depth + 1);
    return copy;
  }
  if (value === null || isRecord(value)) {
    return { ...value, [key]: setPath(own(value, key) ? value[key] : null, parts, replacement, depth + 1) };
  }
  throw new Error(`Cannot set ${key} inside a JSON scalar.`);
}

export function equal(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, i) => equal(value, right[i]));
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length &&
      keys.every((key) => own(right, key) && equal(left[key], right[key]));
  }
  return false;
}

export function jsonKey(value) {
  return JSON.stringify(value, (_, item) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    : item);
}

export function diffJson(before, after) {
  const operations = [];
  function diff(left, right, path) {
    if (left === right) return;
    if (Array.isArray(left) && Array.isArray(right)) {
      const shared = Math.min(left.length, right.length);
      for (let index = 0; index < shared; index++) diff(left[index], right[index], childPointer(path, index));
      for (let index = left.length - 1; index >= shared; index--) {
        operations.push({ op: 'remove', path: childPointer(path, index) });
      }
      for (let index = shared; index < right.length; index++) {
        operations.push({ op: 'add', path: childPointer(path, index), value: right[index] });
      }
    } else if (isRecord(left) && isRecord(right)) {
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
      for (const key of keys) {
        const target = childPointer(path, key);
        if (!own(right, key)) operations.push({ op: 'remove', path: target });
        else if (!own(left, key)) operations.push({ op: 'add', path: target, value: right[key] });
        else diff(left[key], right[key], target);
      }
    } else {
      operations.push({ op: 'replace', path, value: right });
    }
  }
  diff(before, after, '');
  return operations;
}

function patchKey(value, key, adding) {
  if (Array.isArray(value)) {
    if (adding && key === '-') return value.length;
    if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length + Number(adding)) {
      throw new Error(`Invalid array index: ${key}.`);
    }
    return Number(key);
  }
  if (!isRecord(value)) throw new Error(`Cannot access ${key} inside a JSON scalar.`);
  if (!adding && !Object.hasOwn(value, key)) throw new Error(`Missing property: ${key}.`);
  return key;
}

function requiredPath(value, parts) {
  for (const part of parts) value = value[patchKey(value, part, false)];
  return value;
}

function patchPath(value, parts, op, replacement, depth = 0) {
  if (depth === parts.length) return op === 'remove' ? null : replacement;
  const last = depth === parts.length - 1;
  const key = patchKey(value, parts[depth], last && op === 'add');
  if (Array.isArray(value)) {
    const copy = value.slice();
    if (last && op === 'add') copy.splice(key, 0, replacement);
    else if (last && op === 'remove') copy.splice(key, 1);
    else copy[key] = last ? replacement : patchPath(value[key], parts, op, replacement, depth + 1);
    return copy;
  }
  if (last && op === 'remove') {
    const copy = { ...value };
    delete copy[key];
    return copy;
  }
  const next = last ? replacement : patchPath(value[key], parts, op, replacement, depth + 1);
  return { ...value, [key]: next };
}

function patchOperation(spec, compileValue) {
  if (!isRecord(spec) || !Object.hasOwn(spec, 'op') || !Object.hasOwn(spec, 'path')) {
    throw new Error('Expected an operation object with op and path.');
  }
  const { op, path } = spec;
  const parts = pointerParts(path);
  switch (op) {
    case 'add':
    case 'replace':
    case 'test': {
      if (!Object.hasOwn(spec, 'value')) throw new Error(`${op} requires a value.`);
      const read = compileValue(spec);
      if (op !== 'test') return (input, root, index) => patchPath(input, parts, op, read(input, root, index));
      return (input, root, index) => {
        if (!equal(requiredPath(input, parts), read(input, root, index))) {
          throw new Error(`Test failed at ${JSON.stringify(path)}.`);
        }
        return input;
      };
    }
    case 'remove':
      return (input) => patchPath(input, parts, op);
    case 'copy':
    case 'move': {
      if (!Object.hasOwn(spec, 'from')) throw new Error(`${op} requires a from pointer.`);
      const from = pointerParts(spec.from);
      if (op === 'move' && from.length < parts.length && from.every((key, index) => key === parts[index])) {
        throw new Error('Cannot move a value into its own descendant.');
      }
      return (input) => {
        const source = requiredPath(input, from);
        const next = op === 'move' ? patchPath(input, from, 'remove') : input;
        return patchPath(next, parts, 'add', source);
      };
    }
    default:
      throw new Error(`Unknown JSON Patch operation: ${String(op)}.`);
  }
}

export function compilePatch(spec, compileValue = ({ value }) => () => value) {
  if (!Array.isArray(spec)) throw new Error('Expected a JSON Patch operation array.');
  function report(index, action) {
    try {
      return action();
    } catch (error) {
      throw new Error(`JSON Patch operation ${index + 1}: ${error.message}`);
    }
  }
  const operations = spec.map((operation, index) => report(index, () => patchOperation(operation, compileValue)));
  return (value) => operations.reduce((document, operation, index) =>
    report(index, () => operation(document, value, index)), value);
}
