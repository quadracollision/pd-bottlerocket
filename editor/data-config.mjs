import { chunkSize, compileExpression, isRecord, pointerParts, prepareSort } from './data-expression.mjs';
import { compileDataShape, isReturnName } from './flow-inputs.mjs';
import { lineFileOptions, prepareFileArgs, prepareFileConfig } from './data-files.mjs';
import { compilePatch, jsonKey } from './data-json.mjs';
import { prepareJoin } from './data-join.mjs';
import { preparePivot } from './data-pivot.mjs';
import { prepareReducer, prepareSummary } from './data-summary.mjs';
import { parsePdGroups, parsePdInitialValue, parsePdLiteral } from './pd-atoms.mjs';
import { literalPdOperand, parsePdExpressionGroup, parsePdOperands } from './pd-expression.mjs';

export const expressionDataBoxes = new Set([
  'data/eval', 'data/map', 'data/filter', 'data/flat-map', 'data/group', 'data/group-by', 'data/branch', 'data/try', 'data/unique',
  'data/partition', 'data/unique-stream',
]);
export const hostRequestBoxes = new Set(['data/request', 'data/request-all']);
export const namedDataBoxes = new Set(['data/return', 'data/trace', 'data/emit', ...hostRequestBoxes]);
export const shapeDataBoxes = new Set(['data/validate', 'data/assert']);
export const configurablePortBoxes = new Set(['data/route', 'data/unpack', 'data/record']);
export const pdMessageAdapters = new Set(['data/from-pd', 'data/to-pd']);
export const patchValueExpression = Symbol('Pd patch value expression');
export const fileConfigOps = new Set([
  ...expressionDataBoxes, 'data/value', 'data/store', 'data/set', 'data/reduce', 'data/scan', 'data/join', 'data/state', 'data/while', 'data/chunk',
  'data/index-by',
  'data/summarize', 'data/summarize-stream', 'data/patch', 'data/pivot', 'data/sort', 'data/window', 'data/state-by',
  ...shapeDataBoxes, ...configurablePortBoxes,
  'data/write-lines',
]);
const specializedInlets = new Map([
  ['data/collect', ['input', 'control']],
  ['data/unique-stream', ['input', 'control']],
  ['data/diff', ['target', 'baseline']],
  ['data/join', ['left', 'right']],
  ['data/lookup', ['key', 'table']],
]);
const specializedOutlets = new Map([
  ['data/branch', ['true', 'false', 'error']],
  ['data/lookup', ['result', 'missing', 'error']],
  ['data/partition', ['matched', 'unmatched', 'error']],
  ['data/try', ['result', 'rejected', 'error']],
  ['data/validate', ['valid', 'invalid', 'error']],
  ['data/request', ['reply', 'rejected', 'error']],
  ['data/request-all', ['results', 'error']],
  ['data/state-by', ['update', 'snapshot', 'error']],
  ['data/each', ['item', 'status']],
  ['data/read-lines', ['line', 'status']],
  ['data/write-lines', ['line', 'status']],
]);
const dataBoxes = new Set([
  ...fileConfigOps, 'data/parse', 'data/stringify', 'data/from-pd', 'data/to-pd', 'data/audio-format',
  'data/get', 'data/each', 'data/collect', 'data/read', 'data/read-lines', 'data/write', 'data/write-lines', 'data/diff', 'data/unpivot',
  'data/lookup',
]);

export function dataBoxNames() {
  return [...new Set([...dataBoxes, ...namedDataBoxes, 'data/pack'])].sort();
}

export function indexedEach(args) {
  if (!args.length) return false;
  if (args.length === 1 && args[0] === '-indexed') return true;
  throw new Error('data/each accepts an optional -indexed flag.');
}

export function configuredDataPorts(box, { names }) {
  const inlets = box === 'data/record' ? names : ['input'];
  const outlets = box === 'data/record' ? ['result', 'error'] :
    box === 'data/route' ? [...names, 'otherwise', 'error'] : [...names, 'error'];
  return { inlets: inlets.length, outlets: outlets.length, names: { inlets, outlets } };
}

function validConfiguredPort(box, name) {
  return isReturnName(name) && (box === 'data/record' || name !== 'error') &&
    (box !== 'data/route' || name !== 'otherwise');
}

export function parsePdRoute(atoms) {
  const [by, ...entries] = parsePdOperands(atoms);
  if (entries.length === 0) throw new Error('data/route by needs at least one ( case name value ) group.');
  const cases = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 3 || entry[0] !== 'case') {
      throw new Error('Use ( case name value ) with a literal value.');
    }
    const [, name, value] = entry;
    if (!validConfiguredPort('data/route', name)) throw new Error(`Invalid route name: ${name}.`);
    if (cases.has(name)) throw new Error(`Duplicate route name: ${name}.`);
    cases.set(name, literalPdOperand(value, `Route case ${name}`));
  }
  return { by, cases: Object.fromEntries(cases) };
}

export function parsePdFields(atoms, box) {
  const unpacking = box === 'data/unpack';
  const fieldsAndValues = unpacking ? parsePdGroups(atoms) : atoms;
  if (!fieldsAndValues.length || fieldsAndValues.length % 2) {
    throw new Error(`${box} fields expects one or more name and value pairs.`);
  }
  const fields = new Map();
  const parse = unpacking ? parsePdLiteral : parsePdInitialValue;
  for (let index = 0; index < fieldsAndValues.length; index += 2) {
    const name = fieldsAndValues[index];
    const value = fieldsAndValues[index + 1];
    if (!validConfiguredPort(box, name)) throw new Error(`Invalid field name: ${name}.`);
    if (fields.has(name)) throw new Error(`Duplicate field name: ${name}.`);
    fields.set(name, Array.isArray(value) ? parsePdExpressionGroup(value) : parse(value));
  }
  return Object.fromEntries(fields);
}

export function configuredPortArguments(box, args) {
  if (box === 'data/route' && args[0] === 'by') {
    const { cases } = parsePdRoute(args.slice(1));
    const names = Object.keys(cases);
    return { count: names.length, names, settings: args };
  }
  if (args[0] === 'fields' && (box === 'data/record' || box === 'data/unpack')) {
    const names = Object.keys(parsePdFields(args.slice(1), box));
    return { count: names.length, names, settings: args };
  }
  const count = Number(args[0]);
  if (args.length < 2 || !Number.isInteger(count) || count < 1 || count > 536870911 || Math.fround(count) !== count) {
    throw new Error(`${box} expects a positive ${box === 'data/route' ? 'case' : 'field'} count and a configuration.`);
  }
  if (args[1] !== '-ports') return { count, settings: args.slice(1) };
  const names = args.slice(2, count + 2);
  const settings = args.slice(count + 2);
  if (names.length !== count || !settings.length || new Set(names).size !== count ||
      !names.every((name) => validConfiguredPort(box, name))) {
    throw new Error(`${box} -ports expects ${count} unique port names followed by a configuration.`);
  }
  return { count, names, settings };
}

export function pdDataLibraries(args) {
  let settings = args;
  let functionFile, functionModule, shapeFile;
  while (settings[0] === '-functions' || settings[0] === '-shapes') {
    const [option, reference, index] = settings;
    if (typeof reference !== 'string' || !reference.startsWith('@') || reference.length < 2) {
      throw new Error(`${option} expects an @file path.`);
    }
    const filename = reference.slice(1);
    if (option === '-shapes') {
      if (shapeFile || !filename.endsWith('.pd')) throw new Error('-shapes expects one native .pd file.');
      shapeFile = filename;
      settings = settings.slice(2);
    } else {
      if (functionFile) throw new Error('Use one -functions file per box.');
      const native = filename.endsWith('.pd');
      functionFile = filename;
      functionModule = native ? 0 : index;
      settings = settings.slice(native ? 2 : 3);
    }
  }
  return { settings, functionFile, functionModule, shapeFile };
}

export function dataBoxPorts(box, args) {
  if (pdMessageAdapters.has(box) && args?.length && (args.length !== 1 || args[0] !== '-message')) {
    throw new Error(`${box} accepts an optional -message flag.`);
  }
  if (box === 'data/lookup' && args?.length) throw new Error('data/lookup takes no arguments.');
  if (box === 'data/each' && args) indexedEach(args);
  const outlets = specializedOutlets.get(box) ?? ['result', 'error'];
  const inlets = specializedInlets.get(box) ?? ['input'];
  if (configurablePortBoxes.has(box)) {
    const recording = box === 'data/record';
    if (!args) return recording ? { outlets: outlets.length, names: { outlets } } : { inlets: 1, names: { inlets } };
    const { count, names } = configuredPortArguments(box, args);
    if (names) return configuredDataPorts(box, { names });
    return recording ? { inlets: count, outlets: outlets.length, names: { outlets } } :
      { inlets: 1, outlets: count + (box === 'data/route' ? 2 : 1), names: { inlets } };
  }
  if (args && (box === 'data/read' || box === 'data/write')) prepareFileArgs(args);
  if (args && (box === 'data/read-lines' || (box === 'data/write-lines' && !args.join(' ').startsWith('@')))) {
    lineFileOptions(prepareFileArgs(args, box), box);
  }
  if (namedDataBoxes.has(box)) {
    if (args && (args.length !== 1 || !isReturnName(args[0]))) {
      throw new Error(`${box} expects one ${box.slice(5)} name.`);
    }
  } else if (box === 'data/pack') {
    if (!args) return { outlets: outlets.length, names: { outlets } };
    const count = Number(args[0] ?? 2);
    if (args.length > 1 || !Number.isInteger(count) || count < 1 || Math.fround(count) !== count) {
      throw new Error('data/pack expects a positive integer inlet count.');
    }
    return { inlets: count, outlets: outlets.length, names: { outlets } };
  } else if (!dataBoxes.has(box)) return;
  return { inlets: inlets.length, outlets: outlets.length, names: { inlets, outlets } };
}

function orderedPortNames(box, fields, order) {
  const names = Object.keys(fields);
  if (order === undefined) return names;
  if (names.length !== order.length) {
    throw new Error(`This ${box} box requires exactly ${order.length} ${box === 'data/route' ? 'cases' : 'fields'}.`);
  }
  const missing = order.find((name) => !Object.hasOwn(fields, name));
  if (missing !== undefined) throw new Error(`This ${box} box requires the configured port "${missing}".`);
  return order;
}

function prepareRoute(spec, compile, order) {
  if (!isRecord(spec) || !Object.hasOwn(spec, 'by') || !isRecord(spec.cases) || !Object.keys(spec.cases).length ||
      Object.keys(spec).some((key) => key !== 'by' && key !== 'cases')) {
    throw new Error('route requires a by expression and a nonempty cases object.');
  }
  const names = orderedPortNames('data/route', spec.cases, order);
  const indexes = new Map();
  for (const [index, name] of names.entries()) {
    if (!validConfiguredPort('data/route', name)) throw new Error(`Invalid route name: ${name}.`);
    const key = jsonKey(spec.cases[name]);
    if (indexes.has(key)) throw new Error(`Duplicate route value for ${name}.`);
    indexes.set(key, index);
  }
  return { names, indexes, by: compile(spec.by) };
}

export function prepareDataConfig(box, spec, compile = compileExpression, portOrder, resolveShape = (shape) => shape) {
  if (expressionDataBoxes.has(box)) return compile(spec);
  if (box === 'data/chunk') return chunkSize(spec);
  switch (box) {
    case 'data/value':
    case 'data/store':
      return spec;
    case 'data/get':
      return pointerParts(spec);
    case 'data/patch':
      return compilePatch(spec, ({ value, [patchValueExpression]: computed }) => {
        if (!computed) return () => value;
        const read = compile(value);
        return (item, root, index) => read({ item, root, index, acc: null });
      });
    case 'data/validate':
      if (isRecord(spec) && Object.hasOwn(spec, 'shape')) {
        if (spec.allErrors !== true || Object.keys(spec).length !== 2) {
          throw new Error('Use shape and allErrors: true to report all validation issues.');
        }
        return compileDataShape(resolveShape(spec.shape), { allErrors: true });
      }
      return compileDataShape(resolveShape(spec));
    case 'data/assert': {
      if (isRecord(spec) && Object.hasOwn(spec, 'predicate')) {
        if (Object.keys(spec).length !== 1) throw new Error('An assertion expects one predicate expression.');
        const test = compile(spec.predicate);
        return (scope) => {
          if (!test(scope)) throw new Error('Assertion predicate returned a false value.');
        };
      }
      const validate = compileDataShape(resolveShape(spec));
      return ({ item }) => validate(item);
    }
    case 'data/sort':
      return prepareSort(spec, compile);
    case 'data/route':
      return prepareRoute(spec, compile, portOrder);
    case 'data/unpack': {
      if (!isRecord(spec)) throw new Error('unpack expects an object mapping outlet names to JSON Pointers or expressions.');
      const names = orderedPortNames(box, spec, portOrder);
      if (!names.length) throw new Error('unpack expects at least one field.');
      for (const name of names) {
        if (!validConfiguredPort(box, name)) throw new Error(`Invalid unpack outlet name: ${name}.`);
      }
      const read = names.map((name) => {
        const selector = spec[name];
        return compile(Array.isArray(selector) ? selector : ['get', selector]);
      });
      return { names, read };
    }
    case 'data/record': {
      if (!isRecord(spec) || !Object.keys(spec).length) {
        throw new Error('record expects an object mapping at least one inlet name to an initial value.');
      }
      const names = orderedPortNames(box, spec, portOrder);
      for (const name of names) {
        if (!isReturnName(name)) throw new Error(`Invalid record inlet name: ${name}.`);
      }
      return { names, initial: spec };
    }
    case 'data/read':
    case 'data/write': return prepareFileConfig(spec);
    case 'data/read-lines':
    case 'data/write-lines': return lineFileOptions(prepareFileConfig(spec, box), box);
    case 'data/set':
      if (!isRecord(spec) || !Object.hasOwn(spec, 'value')) throw new Error('set requires path and value fields.');
      return { path: pointerParts(spec.path), expression: compile(spec.value) };
    case 'data/while': {
      const fields = ['limit', 'initial', 'while', 'step'];
      if (!isRecord(spec) || !fields.every((key) => Object.hasOwn(spec, key))) {
        throw new Error('while requires limit, initial, while, and step fields.');
      }
      return compile(['while', ...fields.map((key) => spec[key])]);
    }
    case 'data/reduce':
    case 'data/scan':
    case 'data/state':
      return prepareReducer(spec, box.slice(5), compile);
    case 'data/state-by': {
      if (!isRecord(spec) || !Object.hasOwn(spec, 'by') ||
          Object.keys(spec).some((key) => !['by', 'initial', 'step'].includes(key))) {
        throw new Error('state-by requires by, initial, and step fields.');
      }
      return { by: compile(spec.by), ...prepareReducer(spec, 'state-by', compile) };
    }
    case 'data/window': {
      if (!isRecord(spec) || Object.keys(spec).some((key) => !['size', 'step', 'partial'].includes(key))) {
        throw new Error('window requires a size and accepts step and partial.');
      }
      const { size, step = 1, partial = false } = spec;
      if (!Number.isInteger(size) || size < 1 || size > 4294967295) {
        throw new Error('window size must be a positive array length.');
      }
      if (!Number.isSafeInteger(step) || step < 1 || typeof partial !== 'boolean') {
        throw new Error('window step must be a positive integer and partial must be boolean.');
      }
      return { size, step, partial };
    }
    case 'data/summarize':
    case 'data/summarize-stream':
      return prepareSummary(spec, compile);
    case 'data/pivot':
      return preparePivot(spec, compile);
    case 'data/index-by':
      if (!isRecord(spec) || !Object.hasOwn(spec, 'by') || Object.keys(spec).some((key) => !['by', 'value'].includes(key))) {
        throw new Error('index-by expects a by expression and an optional value expression.');
      }
      return { by: compile(spec.by), value: Object.hasOwn(spec, 'value') ? compile(spec.value) : undefined };
    case 'data/join':
      return prepareJoin(spec, compile);
    default:
      throw new Error('This object takes no configuration.');
  }
}
