import { dataFileFormat, jsonFileFormat, validateDataFormat } from './data-files.mjs';
import { childPointer as childPath, isRecord, jsonKey } from './data-json.mjs';
import { pdAtom, pdMessageFromValue } from './pd-message.mjs';
import { withPdSourceLocation, workflowStepError, workflowValidationError } from './workflow-errors.mjs';

const types = ['json', 'array', 'object', 'string', 'number', 'integer', 'boolean', 'null'];
const recordFields = ['properties', 'required', 'additionalProperties'];
const boundGroups = [
  { types: ['number', 'integer'], lower: 'minimum', upper: 'maximum', measure: (value) => value },
  { types: ['string'], lower: 'minLength', upper: 'maxLength', measure: (value) => [...value].length },
  { types: ['array'], lower: 'minItems', upper: 'maxItems', measure: (value) => value.length },
];
const shapeCombinators = ['anyOf', 'allOf'];
const constraintFields = ['pattern', 'enum', ...shapeCombinators, ...boundGroups.flatMap(({ lower, upper }) => [lower, upper])];
const shapeFields = ['type', 'items', 'description', ...recordFields, ...constraintFields];
const declarationFields = ['receiver', 'delivery', 'default', ...shapeFields];
const nativeMessageShape = {
  type: 'object', required: ['selector'], additionalProperties: false,
  properties: {
    selector: { type: 'string', minLength: 1, pattern: '^[^\\x00]+$' },
    args: { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'boolean' }, { type: 'string', pattern: '^[^\\x00]*$' }] } },
  },
};
const nativeMessageArguments = new Map([
  ['bang', { type: 'array', maxItems: 0 }],
  ['float', { type: 'array', minItems: 1, maxItems: 1, items: { anyOf: [{ type: 'number' }, { type: 'boolean' }] } }],
  ['symbol', { type: 'array', minItems: 1, maxItems: 1, items: { type: 'string' } }],
]);
const readInputPdMessage = compilePdMessage('input');
export const runtimeInputsPath = (entry) => entry + '.runtime-inputs.json';

export const isReturnName = (name) => typeof name === 'string' && /^[a-zA-Z][\w-]*$/.test(name);

export function relativeFlowPath(path) {
  if (typeof path !== 'string' || /^[a-z]:/i.test(path) || path.split('/').some((part) =>
    !part || part === '.' || part === '..' || /[\\\0]/.test(part))) {
    throw new Error(`Invalid workflow file path: ${path}`);
  }
  return path;
}

export function fileList(value = []) {
  if (!Array.isArray(value)) throw new Error('Workflow file lists must be arrays.');
  return [...new Set(value.map(relativeFlowPath))];
}

export function compileWorkflowReturns(spec) {
  const returnShapes = new Map();
  if (isRecord(spec)) {
    for (const [name, shape] of Object.entries(spec)) {
      if (!isReturnName(name)) throw new Error(`Invalid workflow return name: ${name}.`);
      returnShapes.set(name, compileShape(shape, name, 'return'));
    }
    return { returns: [...returnShapes.keys()], returnShapes };
  }
  if (!Array.isArray(spec) || !spec.every(isReturnName) || new Set(spec).size !== spec.length) {
    throw new Error('Workflow returns must be an array of unique names or an object of named return shapes.');
  }
  return { returns: spec, returnShapes };
}

export function compileWorkflowOutputShapes(declarations) {
  if (!isRecord(declarations)) throw new Error('Workflow output shapes must be an object keyed by file path.');
  return new Map(Object.entries(declarations).map(([path, shape]) => [
    relativeFlowPath(path), compileShape(shape, path, 'output'),
  ]));
}

export function compileRuntimeFileContracts(declarations) {
  if (!isRecord(declarations)) throw new Error('File input declarations must be an object keyed by file path.');
  const contracts = new Map();
  for (const [path, settings] of Object.entries(declarations)) {
    relativeFlowPath(path);
    if (settings === null) continue;
    if (!isRecord(settings) || Object.keys(settings).some((key) => !['format', 'delimiter', 'shape'].includes(key))) {
      throw new Error(`File input ${path} needs an object with optional format, delimiter, and shape fields.`);
    }
    const { format, delimiter, shape } = settings;
    if (format === 'binary') {
      if (delimiter !== undefined) throw new Error(`File input ${path}: A custom delimiter requires CSV format.`);
    } else validateDataFormat(format, delimiter);
    const validate = Object.hasOwn(settings, 'shape') ? compileShape(shape, path, 'file input') : undefined;
    contracts.set(path, { format: dataFileFormat(path, format, delimiter), delimiter, validate });
  }
  return contracts;
}

export function shapeSchema({ type, description, items, properties, required, additionalProperties, ...rest }) {
  const schema = {};
  if (type && type !== 'json') schema.type = type;
  if (description !== undefined) schema.description = description;
  if (items !== undefined) schema.items = shapeSchema(items);
  if (properties !== undefined) {
    schema.properties = Object.fromEntries(Object.entries(properties).map(([name, shape]) => [name, shapeSchema(shape)]));
  }
  if (required !== undefined) schema.required = required;
  if (additionalProperties !== undefined) schema.additionalProperties = additionalProperties;
  for (const key of constraintFields) {
    if (Object.hasOwn(rest, key)) schema[key] = shapeCombinators.includes(key) ? rest[key].map(shapeSchema) : rest[key];
  }
  if (Object.hasOwn(rest, 'default')) schema.default = rest.default;
  return schema;
}

function objectSchema(entries, required) {
  return { type: 'object', properties: Object.fromEntries(entries), required, additionalProperties: false };
}

function describeOperation(description, inputs, declarations, outputs, binaryOutputs, returns, outputDeclarations) {
  const parameters = objectSchema(
    Object.entries(inputs).map(([name, input]) => {
      const schema = shapeSchema(input);
      if (input.delivery !== 'pd-message') return [name, schema];
      const message = shapeSchema(nativeMessageShape);
      const selectors = [...nativeMessageArguments].map(([selector, shape]) => ({
        if: { properties: { selector: { const: selector } } },
        then: { ...(shape.minItems ? { required: ['args'] } : {}), properties: { args: shapeSchema(shape) } },
      }));
      return [name, { ...schema, allOf: [message, ...selectors] }];
    }),
    Object.keys(inputs).filter((name) => !Object.hasOwn(inputs[name], 'default')),
  );
  const fileSchemas = outputs.map((path) => {
    const format = jsonFileFormat(path);
    const decodedShape = binaryOutputs.has(path) ? objectSchema([['byteLength', { type: 'integer', minimum: 0 }]], ['byteLength']) :
      format === 'jsonl' ? { type: 'array', items: {} } : format === 'json' ? {} : { type: 'string' };
    if (!Object.hasOwn(outputDeclarations, path)) return [path, decodedShape];
    const declaredShape = shapeSchema(outputDeclarations[path]);
    return [path, Object.keys(decodedShape).length ? { allOf: [decodedShape, declaredShape] } : declaredShape];
  });
  const result = objectSchema([
    ...fileSchemas,
    ...returns.map((name) => [name, isRecord(declarations) ? shapeSchema(declarations[name]) : {}]),
  ], [...outputs, ...returns]);
  return { description, parameters, result };
}

function compileOperation({
  description, trigger, runtimeInputs = {}, inputOrder, returns: declaredReturns = [], ticks = 0,
  outputs: paths, binaryOutputs: binaryPaths, runtimeFiles: filePaths, freshOutputs = false,
}) {
  if (description !== undefined && typeof description !== 'string') {
    throw new Error('Workflow description must be a string.');
  }
  if (trigger !== undefined && (typeof trigger !== 'string' || !trigger || /\0/.test(trigger))) {
    throw new Error('Workflow trigger must be a nonempty Pd receiver name.');
  }
  const { returns, returnShapes } = compileWorkflowReturns(declaredReturns);
  if (!Number.isSafeInteger(ticks) || ticks < 0) throw new Error('Workflow ticks must be a nonnegative integer.');
  if (typeof freshOutputs !== 'boolean') throw new Error('Workflow freshOutputs must be true or false.');
  const binaryOutputs = new Set(fileList(binaryPaths));
  const outputDeclarations = isRecord(paths) ? paths : {};
  const outputShapes = compileWorkflowOutputShapes(outputDeclarations);
  const outputPaths = isRecord(paths) ? outputShapes.keys() : fileList(paths);
  const outputs = [...new Set([...outputPaths, ...binaryOutputs])];
  for (const name of returns) {
    if (outputs.includes(name)) throw new Error(`Return ${name} conflicts with a file output.`);
  }
  const inputs = compileRuntimeInputs(runtimeInputs, inputOrder);
  const runtimeFileDeclarations = isRecord(filePaths) ? filePaths : {};
  const runtimeFileContracts = compileRuntimeFileContracts(runtimeFileDeclarations);
  const runtimeFiles = isRecord(filePaths) ? Object.keys(filePaths) : fileList(filePaths);
  for (const path of runtimeFileContracts.keys()) {
    if (freshOutputs && outputs.includes(path)) throw new Error(`File input ${path} conflicts with a fresh output.`);
  }
  const contract = describeOperation(description, runtimeInputs, declaredReturns, outputs, binaryOutputs, returns, outputDeclarations);
  contract.inputOrder = inputs.map(({ name }) => name);
  const nativeInputs = inputs.filter(({ delivery }) => delivery !== undefined).map(({ name }) => name);
  if (nativeInputs.length) contract.nativeInputs = nativeInputs;
  if (runtimeFiles.length) contract.runtimeFiles = runtimeFiles;
  if (runtimeFileContracts.size) contract.runtimeFileContracts = Object.fromEntries(
    [...runtimeFileContracts].map(([path, { format, delimiter, validate }]) => [path, {
      format, ...(delimiter === undefined ? {} : { delimiter }),
      ...(validate ? { shape: shapeSchema(runtimeFileDeclarations[path].shape) } : {}),
    }]),
  );
  if (freshOutputs) contract.freshOutputs = true;
  return {
    trigger, runtimeInputs: inputs, runtimeFiles, runtimeFileContracts, runtimeFileDeclarations, returns, returnShapes, ticks,
    outputs, outputShapes, outputDeclarations, binaryOutputs, freshOutputs, contract,
  };
}

export function runtimeInterface({ operations = {}, sampleRate, audioChannels, ...spec }, operationLocations = new Map()) {
  if (!isRecord(operations)) throw new Error('Workflow operations must be an object keyed by name.');
  if (sampleRate !== undefined && (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 2147483647 ||
      Math.fround(sampleRate) !== sampleRate)) {
    throw new Error('Workflow sampleRate must be a positive integer rate representable by Pd.');
  }
  if (audioChannels !== undefined) {
    if (!isRecord(audioChannels) || Object.keys(audioChannels).some((key) => !['inputs', 'outputs'].includes(key))) {
      throw new Error('Workflow audioChannels must be an object with optional inputs and outputs counts.');
    }
    const { inputs = 2, outputs = 2 } = audioChannels;
    if (![inputs, outputs].every((value) => Number.isInteger(value) && value >= 0 && value <= 32)) {
      throw new Error('Workflow audioChannels counts must be integers from 0 to 32.');
    }
    audioChannels = { inputs, outputs };
  }
  const named = new Map();
  for (const [name, operation] of Object.entries(operations)) {
    if (!isReturnName(name) || !isRecord(operation) ||
        !Object.keys(operation).every((key) =>
          ['description', 'trigger', 'runtimeInputs', 'runtimeFiles', 'inputOrder', 'returns', 'ticks', 'outputs',
            'binaryOutputs', 'freshOutputs'].includes(key))) {
      throw withPdSourceLocation(new Error(`Invalid workflow operation: ${name}.`), operationLocations.get(name));
    }
    try {
      named.set(name, compileOperation(operation));
    } catch (error) {
      throw withPdSourceLocation(new Error(`Operation ${name}: ${error.message}`), operationLocations.get(name));
    }
  }
  return { ...compileOperation(spec), operations: named, sampleRate, audioChannels };
}

export function hasDefaultOperation({ trigger, runtimeInputs, runtimeFiles, returns, outputs, ticks }) {
  return Boolean(trigger || runtimeInputs.length || runtimeFiles?.length || returns.length || outputs.length || ticks);
}

export function workflowOperation(workflow, name) {
  if (name !== undefined) {
    const operation = workflow.operations.get(name);
    if (!operation) throw new Error(`Unknown workflow operation: ${name}.`);
    return operation;
  }
  if (workflow.operations.size && !hasDefaultOperation(workflow)) {
    throw new Error(`Choose a workflow operation: ${[...workflow.operations.keys()].join(', ')}.`);
  }
  return workflow;
}

export function validateWorkflowSteps(steps) {
  if (!Array.isArray(steps)) throw new Error('Workflow steps must be a JSON array of calls.');
  for (const [index, step] of steps.entries()) {
    if (!isRecord(step) || Object.keys(step).some((key) => !['operation', 'input', 'files'].includes(key)) ||
        (step.operation !== undefined && (typeof step.operation !== 'string' || !step.operation))) {
      throw workflowStepError(index, undefined, new Error('Expected an object with optional operation, input, and files fields.'));
    }
  }
}

export function workflowCommandOptions(operation) {
  const { returns, returnShapes, ticks, outputs, outputDeclarations, binaryOutputs, freshOutputs, runtimeFileDeclarations, contract } = operation;
  const returnDeclarations = Object.fromEntries([...returnShapes.keys()].map((key) => [key, contract.result.properties[key]]));
  return { returns, returnDeclarations, ticks, outputs, outputDeclarations, binaryOutputs, freshOutputs, runtimeFileDeclarations };
}

function checkType(value, type, path, kind = 'input') {
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const matches = type === 'integer' ? Number.isInteger(value) : type === 'json' || actual === type;
  if (!matches) throw workflowValidationError(`Runtime ${kind} ${path} must be of type ${type}.`, kind, path, 'type');
}

function reportValidationError(error, report) {
  if (!report || !error?.validation) throw error;
  report(error);
}

function compileValueCheck(spec, type, path, kind) {
  const constraints = [];
  const declaration = `Runtime ${kind} ${path}`;
  if (Object.hasOwn(spec, 'enum')) {
    if (!Array.isArray(spec.enum) || !spec.enum.length) throw new Error(`${declaration} enum must be a nonempty array.`);
    const values = JSON.parse(encodeJSON(spec.enum, `${declaration} enum`));
    const keys = new Set(values.map(jsonKey));
    if (keys.size !== values.length) throw new Error(`${declaration} enum values must be unique.`);
    constraints.push((value, location) => {
      if (!keys.has(jsonKey(value))) {
        throw workflowValidationError(`Runtime ${kind} ${location} is not one of the allowed values.`, kind, location, 'enum');
      }
    });
  }
  if (Object.hasOwn(spec, 'anyOf')) {
    if (!Array.isArray(spec.anyOf) || !spec.anyOf.length) throw new Error(`${declaration} anyOf must be a nonempty array.`);
    const alternatives = Array.from(spec.anyOf, (candidate, index) =>
      compileShape(candidate, childPath(childPath(path, 'anyOf'), index), kind));
    constraints.push((value, location) => {
      for (const validate of alternatives) {
        try {
          validate(value, location);
          return;
        } catch {
          // Continue until one alternative accepts the value.
        }
      }
      throw workflowValidationError(`Runtime ${kind} ${location} does not match any declared alternative.`, kind, location, 'anyOf');
    });
  }
  if (Object.hasOwn(spec, 'allOf')) {
    if (!Array.isArray(spec.allOf) || !spec.allOf.length) throw new Error(`${declaration} allOf must be a nonempty array.`);
    const members = Array.from(spec.allOf, (candidate, index) =>
      compileShape(candidate, childPath(childPath(path, 'allOf'), index), kind));
    constraints.push((value, location, report) => {
      for (const validate of members) validate(value, location, report);
    });
  }
  for (const { types, lower, upper, measure } of boundGroups) {
    if (!Object.hasOwn(spec, lower) && !Object.hasOwn(spec, upper)) continue;
    if (!types.includes(type)) throw new Error(`${declaration} can only declare ${lower} or ${upper} for ${types.join(' or ')}.`);
    const numeric = type === 'number' || type === 'integer';
    const min = Object.hasOwn(spec, lower) ? spec[lower] : -Infinity;
    const max = Object.hasOwn(spec, upper) ? spec[upper] : Infinity;
    for (const key of [lower, upper]) {
      if (!Object.hasOwn(spec, key)) continue;
      const bound = spec[key];
      if (numeric ? !Number.isFinite(bound) : !Number.isSafeInteger(bound) || bound < 0) {
        throw new Error(`${declaration} ${key} must be ${numeric ? 'a finite number' : 'a nonnegative integer'}.`);
      }
    }
    if (min > max) throw new Error(`${declaration} ${lower} must not exceed ${upper}.`);
    constraints.push((value, location) => {
      const measured = measure(value);
      if (measured < min || measured > max) {
        const [rule, bound] = measured < min ? [lower, min] : [upper, max];
        throw workflowValidationError(`Runtime ${kind} ${location} violates ${rule} ${bound}.`, kind, location, rule);
      }
    });
  }
  if (Object.hasOwn(spec, 'pattern')) {
    const source = spec.pattern;
    if (type !== 'string' || typeof source !== 'string') {
      throw new Error(`${declaration} requires a string pattern on a string shape.`);
    }
    let pattern;
    try {
      pattern = new RegExp(source, 'u');
    } catch (error) {
      throw new Error(`${declaration} has an invalid pattern. ${error.message}`);
    }
    constraints.push((value, location) => {
      if (!pattern.test(value)) {
        throw workflowValidationError(`Runtime ${kind} ${location} does not match pattern ${source}.`, kind, location, 'pattern');
      }
    });
  }
  return (value, location, report) => {
    try {
      checkType(value, type, location, kind);
    } catch (error) {
      reportValidationError(error, report);
      return false;
    }
    for (const validate of constraints) {
      try {
        validate(value, location, report);
      } catch (error) {
        reportValidationError(error, report);
      }
    }
    return true;
  };
}

function compileShape(spec, path, kind = 'input') {
  if (!isRecord(spec) || Object.keys(spec).some((key) => !shapeFields.includes(key))) {
    throw new Error(`Invalid type declaration for runtime ${kind} ${path}.`);
  }
  if (Object.hasOwn(spec, 'description') && typeof spec.description !== 'string') {
    throw new Error(`Runtime ${kind} ${path} description must be a string.`);
  }
  const { type = 'json', items, properties = {}, required = [], additionalProperties = true } = spec;
  const hasItems = Object.hasOwn(spec, 'items');
  const hasRecordShape = recordFields.some((key) => Object.hasOwn(spec, key));
  if (!types.includes(type)) throw new Error(`Unknown JSON type for runtime ${kind} ${path}: ${type}.`);
  if (hasItems && type !== 'array') {
    throw new Error(`Runtime ${kind} ${path} can only declare items for an array.`);
  }
  if (hasRecordShape && type !== 'object') {
    throw new Error(`Runtime ${kind} ${path} can only declare properties for an object.`);
  }
  const validateValue = compileValueCheck(spec, type, path, kind);
  if (hasItems) {
    const validateItem = compileShape(items, childPath(path, 'items'), kind);
    return (value, location, report) => {
      if (!validateValue(value, location, report)) return;
      value.forEach((item, index) => validateItem(item, childPath(location, index), report));
    };
  }
  if (hasRecordShape) {
    if (!isRecord(properties) || !Array.isArray(required) ||
        !required.every((key) => typeof key === 'string') || new Set(required).size !== required.length ||
        typeof additionalProperties !== 'boolean') {
      throw new Error(`Invalid object shape for runtime ${kind} ${path}.`);
    }
    if (!additionalProperties && required.some((key) => !Object.hasOwn(properties, key))) {
      throw new Error(`Runtime ${kind} ${path} requires a property it does not declare.`);
    }
    const fields = new Map(Object.entries(properties).map(([key, shape]) =>
      [key, compileShape(shape, childPath(childPath(path, 'properties'), key), kind)]));
    return (value, location, report) => {
      if (!validateValue(value, location, report)) return;
      for (const key of required) {
        if (!Object.hasOwn(value, key)) {
          const path = childPath(location, key);
          reportValidationError(workflowValidationError(`Missing runtime ${kind} field: ${path}.`, kind, path, 'required'), report);
        }
      }
      for (const [key, item] of Object.entries(value)) {
        const validate = fields.get(key);
        if (validate) validate(item, childPath(location, key), report);
        else if (!additionalProperties) {
          const path = childPath(location, key);
          reportValidationError(workflowValidationError(`Unknown runtime ${kind} field: ${path}.`, kind, path, 'additionalProperties'), report);
        }
      }
    };
  }
  return validateValue;
}

export function validateWorkflowValues(shapes, result) {
  for (const [name, validate] of shapes) validate(result[name], name);
}

export { validateWorkflowValues as validateWorkflowReturns };

export function compileDataShape(spec, { allErrors = false } = {}) {
  if (!allErrors) {
    const validate = compileShape(spec, '$', 'value');
    return (value) => { validate(value, '$'); };
  }
  const check = compileDataShapeIssues(spec);
  return (value) => {
    const issues = check(value);
    if (issues.length) throw Object.assign(new Error(issues[0].message), { issues });
  };
}

export function compileDataShapeIssues(spec) {
  const validate = compileShape(spec, '$', 'value');
  return (value) => {
    const issues = [];
    validate(value, '$', ({ message, validation: { path, rule } }) => issues.push({ path, rule, message }));
    return issues;
  };
}

export function compileHostRequestContracts(declarations, expandShape) {
  if (!isRecord(declarations)) throw new Error('Host request contracts must be an object keyed by name.');
  const contracts = new Map();
  for (const [name, spec] of Object.entries(declarations)) {
    if (!isReturnName(name) || !isRecord(spec) || !Object.hasOwn(spec, 'input') || !Object.hasOwn(spec, 'reply') ||
        Object.keys(spec).some((key) => !['description', 'input', 'reply'].includes(key)) ||
        (Object.hasOwn(spec, 'description') && typeof spec.description !== 'string')) {
      throw new Error(`Invalid host request contract ${name}. Declare input and reply shapes.`);
    }
    const schema = { description: spec.description };
    const checks = {};
    for (const part of ['input', 'reply']) {
      try {
        const shape = expandShape(spec[part]);
        checks[part] = compileShape(shape, '$', 'value');
        schema[part] = shapeSchema(shape);
      } catch (error) {
        throw new Error(`Host request ${name} ${part}: ${error.message}`);
      }
    }
    contracts.set(name, { schema, validate(part, value) {
      try {
        checks[part](value, '$');
      } catch (error) {
        throw new Error(`Host request ${name} ${part}: ${error.message}`, { cause: error });
      }
    } });
  }
  return contracts;
}

export function encodeJSON(value, label) {
  return JSON.stringify(value, (_, item) => {
    if (item !== null && !['string', 'number', 'boolean', 'object'].includes(typeof item) ||
        typeof item === 'number' && !Number.isFinite(item)) {
      throw new Error(`${label} must contain only JSON values and finite numbers.`);
    }
    return item;
  });
}

function inputJSON(value, { name, type, validate }) {
  checkType(value, type, name);
  const json = encodeJSON(value, `Runtime input ${name}`);
  if (validate) validate(JSON.parse(json), name);
  return json;
}

export function compilePdMessage(kind = 'value') {
  const validate = compileShape(nativeMessageShape, '$', kind);
  const argumentChecks = new Map([...nativeMessageArguments].map(([selector, shape]) => [selector, compileShape(shape, '$', kind)]));
  return (value, path = '$') => {
    validate(value, path);
    const { selector, args = [] } = value;
    const argsPath = childPath(path, 'args');
    argumentChecks.get(selector)?.(args, argsPath);
    const atoms = args.map((value, index) => {
      try {
        return pdAtom(value);
      } catch (error) {
        const location = childPath(argsPath, index);
        throw workflowValidationError(`Runtime ${kind} ${location}: ${error.message}`, kind, location, 'pdAtom');
      }
    });
    return { selector, atoms };
  };
}

function inputMessage(value, input) {
  const { receiver, delivery, name } = input;
  const json = inputJSON(value, input);
  if (delivery !== 'pd' && delivery !== 'pd-message') return { receiver, json };
  const payload = JSON.parse(json);
  if (delivery === 'pd-message') return { receiver, ...readInputPdMessage(payload, name) };
  try {
    return { receiver, ...pdMessageFromValue(payload) };
  } catch (error) {
    throw new Error(`Runtime input ${name}: ${error.message}`, { cause: error });
  }
}

export function compileRuntimeInputs(spec = {}, inputOrder) {
  if (!isRecord(spec)) throw new Error('runtimeInputs must be an object keyed by input name.');
  const names = Object.keys(spec);
  const order = inputOrder === undefined ? names : inputOrder;
  const orderedNames = new Set(Array.isArray(order) ? order : []);
  if (!Array.isArray(order) || order.length !== names.length || !names.every((name) => orderedNames.has(name))) {
    throw new Error('inputOrder must list each runtime input name exactly once.');
  }
  const receivers = new Set();
  return Array.from(order, (name) => {
    const settings = spec[name];
    if (!isReturnName(name) || !isRecord(settings) ||
        Object.keys(settings).some((key) => !declarationFields.includes(key))) {
      throw new Error(`Invalid runtime input declaration: ${name}.`);
    }
    const { receiver = name, delivery = 'data', default: defaultValue, ...shape } = settings;
    const { type = 'json' } = shape;
    if (typeof receiver !== 'string' || !receiver.trim() || /[\r\n\0]/.test(receiver)) {
      throw new Error(`Runtime input ${name} needs a valid Pd receiver name.`);
    }
    if (receivers.has(receiver)) throw new Error(`Duplicate runtime input receiver: ${receiver}.`);
    if (!['data', 'pd', 'pd-message'].includes(delivery)) throw new Error(`Runtime input ${name} delivery must be data, pd, or pd-message.`);
    if (delivery === 'pd-message' && type !== 'json' && type !== 'object') {
      throw new Error(`Runtime input ${name} using pd-message delivery must have type object or json.`);
    }
    const validate = compileShape(shape, name);
    receivers.add(receiver);
    const input = { name, receiver, type };
    if (delivery !== 'data') input.delivery = delivery;
    if (Object.hasOwn(shape, 'items') || [...recordFields, ...constraintFields].some((key) => Object.hasOwn(shape, key))) {
      input.validate = validate;
    }
    if (Object.hasOwn(settings, 'default')) {
      inputMessage(defaultValue, input);
      input.default = defaultValue;
    }
    return input;
  });
}

export function workflowInputMessages(runtimeInputs, values = {}) {
  if (!isRecord(values)) throw workflowValidationError('Workflow input values must be a JSON object.', 'input', '', 'type');
  const names = new Set(runtimeInputs.map(({ name }) => name));
  for (const name of Object.keys(values)) {
    if (!names.has(name)) throw workflowValidationError(`Unknown runtime input: ${name}.`, 'input', childPath('', name).slice(1), 'additionalProperties');
  }
  return runtimeInputs.map((input) => {
    const { name } = input;
    if (!Object.hasOwn(values, name) && !Object.hasOwn(input, 'default')) {
      throw workflowValidationError(`Missing runtime input: ${name}.`, 'input', name, 'required');
    }
    return inputMessage(Object.hasOwn(values, name) ? values[name] : input.default, input);
  });
}
