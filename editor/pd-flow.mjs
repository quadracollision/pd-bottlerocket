import {
  configurablePortBoxes, configuredDataPorts, dataBoxPorts, fileConfigOps, hostRequestBoxes, prepareDataConfig, shapeDataBoxes,
} from './data-config.mjs';
import { jsonFileFormat } from './data-files.mjs';
import { compileExpression, expressionErrorPointer } from './data-expression.mjs';
import { compileFunctionLibrary } from './data-functions.mjs';
import { childPointer } from './data-json.mjs';
import { layoutFlow } from './flow-layout.mjs';
import { formatPdBoxAtom as atom } from './pd-message.mjs';
import { withPdSourceLocation } from './workflow-errors.mjs';
import { validateRequestFixtures } from './workflow-requests.mjs';
import { compileNamedShapes, shapeConflict, shapeTypes } from './flow-shapes.mjs';
import {
  compileDataShape, compileHostRequestContracts, fileList, hasDefaultOperation, isReturnName, relativeFlowPath, runtimeInterface, runtimeInputsPath,
  shapeSchema, validateWorkflowValues, workflowInputMessages, workflowOperation,
} from './flow-inputs.mjs';
export { relativeFlowPath } from './flow-inputs.mjs';

function coordinate(value) {
  return Number.isInteger(value) && value >= -32768 && value <= 32767;
}

function identifier(value) {
  return typeof value === 'string' && /^[a-zA-Z][\w-]*$/.test(value);
}

const unbound = Symbol('unbound subflow parameter');
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function jsonSettings(value) {
  return JSON.stringify(value, (_, item) => {
    if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('JSON numbers must be finite.');
    return item;
  }, 2) + '\n';
}

function copySettings(value) {
  if (Array.isArray(value)) return value.map(copySettings);
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copySettings(item)]));
  return value;
}

class LocalPdName {
  constructor(path, name) {
    this.symbol = '$0-flow/' + [...path, name].join('/');
  }
}

function validateAudioExpectation(spec, label) {
  if (!record(spec) || !Object.keys(spec).length ||
      Object.keys(spec).some((key) => !['sampleRate', 'frames', 'channels', 'peaks', 'sha256'].includes(key))) {
    throw new Error(`${label} expectAudio needs sampleRate, frames, channels, peaks, or sha256.`);
  }
  for (const [metric, minimum] of [['sampleRate', 1], ['frames', 0], ['channels', 0]]) {
    if (Object.hasOwn(spec, metric) && (!Number.isSafeInteger(spec[metric]) || spec[metric] < minimum)) {
      throw new Error(`${label} expectAudio ${metric} must be an integer of at least ${minimum}.`);
    }
  }
  if (Object.hasOwn(spec, 'sha256') && !isSha256(spec.sha256)) {
    throw new Error(`${label} expectAudio sha256 must be a 64-digit SHA-256 hash.`);
  }
  if (!Object.hasOwn(spec, 'peaks')) return;
  const { peaks, channels } = spec;
  if (!Array.isArray(peaks) || !peaks.length || (channels !== undefined && peaks.length !== channels)) {
    throw new Error(`${label} expectAudio peaks needs one entry per channel.`);
  }
  for (const [index, range] of peaks.entries()) {
    if (!record(range) || !Object.keys(range).length ||
        Object.entries(range).some(([key, value]) => !['minimum', 'maximum'].includes(key) || !Number.isFinite(value) || value < 0) ||
        (range.minimum ?? 0) > (range.maximum ?? Infinity)) {
      throw new Error(`${label} expectAudio peak for channel ${index + 1} needs a valid minimum or maximum.`);
    }
  }
}

function isSha256(value) {
  return typeof value === 'string' && value.length === 64 && /^[\da-f]+$/i.test(value);
}

export function compileCases(cases = [], workflow, sourceLocations = []) {
  if (!Array.isArray(cases)) throw new Error('Workflow cases must be an array.');
  const names = new Set();
  const objectIndex = (value) => Number.isSafeInteger(value) && value >= 0;
  const stepFields = ['operation', 'input', 'files', 'expect', 'expectError', 'expectFileHashes', 'expectAudio',
    'requests', 'events', 'traces'];
  function compileStep({ operation, input, files, expect, expectError, expectFileHashes, expectAudio, requests, events, traces }, label) {
    let selected;
    try {
      selected = workflowOperation(workflow, operation);
    } catch (error) {
      throw new Error(`${label}: ${error.message}`);
    }
    const { outputs, outputShapes, binaryOutputs, returns, returnShapes, runtimeInputs, runtimeFiles } = selected;
    const results = [...outputs, ...returns];
    if (files !== undefined) {
      if (!record(files)) throw new Error(`${label} files must be an object mapping input paths to project fixtures.`);
      for (const [path, fixture] of Object.entries(files)) {
        if (!runtimeFiles.includes(path)) throw new Error(`${label} uses an undeclared workflow file input: ${path}.`);
        try {
          relativeFlowPath(fixture);
        } catch (error) {
          throw new Error(`${label} file fixture for ${path}: ${error.message}`);
        }
      }
    }
    if (expectFileHashes !== undefined) {
      if (expectError !== undefined) throw new Error(`${label} cannot use expectFileHashes with expectError.`);
      if (!record(expectFileHashes) || !Object.keys(expectFileHashes).length) {
        throw new Error(`${label} expectFileHashes must be a nonempty object keyed by output path.`);
      }
      for (const [path, digest] of Object.entries(expectFileHashes)) {
        if (!outputs.includes(path)) throw new Error(`${label} cannot check a hash for undeclared output ${path}.`);
        if (!isSha256(digest)) {
          throw new Error(`${label} expects a 64-digit SHA-256 hash for ${path}.`);
        }
      }
    }
    if (expectAudio !== undefined) {
      if (expectError !== undefined) throw new Error(`${label} cannot use expectAudio with expectError.`);
      validateAudioExpectation(expectAudio, label);
    }
    if (expectError !== undefined) {
      if (expect !== undefined) throw new Error(`${label} must use either expect or expectError.`);
      if (!record(expectError) || !Object.keys(expectError).length ||
          Object.keys(expectError).some((key) => !['message', 'location', 'nativeLocation', 'validation'].includes(key))) {
        throw new Error(`${label} expectError needs at least one of message, location, nativeLocation, or validation.`);
      }
      if (Object.hasOwn(expectError, 'message') && (typeof expectError.message !== 'string' || !expectError.message.trim())) {
        throw new Error(`${label} expectError message must be a nonempty string.`);
      }
      if (Object.hasOwn(expectError, 'validation')) {
        const { validation } = expectError;
        if (!record(validation) || Object.keys(validation).length !== 3 || typeof validation.path !== 'string' ||
            typeof validation.kind !== 'string' || !validation.kind.trim() || typeof validation.rule !== 'string' || !validation.rule.trim()) {
          throw new Error(`${label} expectError validation needs kind, path, and rule strings.`);
        }
      }
      if (Object.hasOwn(expectError, 'location')) {
        const location = expectError.location;
        if (!record(location) || !identifier(location.node) ||
            Object.keys(location).some((key) => !['path', 'node'].includes(key)) ||
            (Object.hasOwn(location, 'path') && (!Array.isArray(location.path) || !location.path.every(identifier)))) {
          throw new Error(`${label} expectError location needs a node and an optional array of subflow IDs.`);
        }
      }
      if (Object.hasOwn(expectError, 'nativeLocation')) {
        const { nativeLocation } = expectError;
        if (!record(nativeLocation) || !objectIndex(nativeLocation.index) ||
            Object.keys(nativeLocation).some((key) => !['path', 'index'].includes(key)) ||
            (Object.hasOwn(nativeLocation, 'path') &&
              (!Array.isArray(nativeLocation.path) || !Array.from(nativeLocation.path).every(objectIndex)))) {
          throw new Error(`${label} expectError nativeLocation needs an object index and an optional array of canvas indexes.`);
        }
      }
    } else {
      if ((!results.length && operation === undefined && events === undefined && traces === undefined && expectAudio === undefined) ||
          !record(expect) ||
          Object.keys(expect).length !== results.length || !results.every((key) => Object.hasOwn(expect, key))) {
        throw new Error(`${label} must specify an expected value for every declared output and return.`);
      }
      for (const path of outputs) {
        if (binaryOutputs.has(path)) {
          const file = expect[path];
          if (!record(file) || Object.keys(file).length !== 1 || !Number.isSafeInteger(file.byteLength) || file.byteLength < 0) {
            throw new Error(`${label} expects a byteLength object for binary output ${path}.`);
          }
          continue;
        }
        const format = jsonFileFormat(path);
        if (!format && typeof expect[path] !== 'string') throw new Error(`${label} expects text for ${path}.`);
        if (format === 'jsonl' && !Array.isArray(expect[path])) throw new Error(`${label} expects an array for ${path}.`);
      }
    }
    try {
      for (const [field, kind, values] of [['events', 'Event', events], ['traces', 'Trace', traces]]) {
        if (values === undefined) continue;
        if (!Array.isArray(values)) throw new Error(`${field} must be an array.`);
        for (const [index, value] of values.entries()) {
          if (!record(value) || !isReturnName(value.name) || value.value === undefined || Object.keys(value).length !== 2) {
            throw new Error(`${kind} ${index + 1} needs a name and a JSON value.`);
          }
        }
        jsonSettings(values);
      }
      if (requests !== undefined) {
        validateRequestFixtures(requests);
        jsonSettings(requests);
      }
      let messages;
      if (expectError === undefined) {
        validateWorkflowValues(returnShapes, expect);
        validateWorkflowValues(outputShapes, expect);
        messages = workflowInputMessages(runtimeInputs, input);
      }
      return { operation, input, files, messages, expect, expectError, expectFileHashes, expectAudio, requests, events, traces };
    } catch (error) {
      throw new Error(`${label}: ${error.message}`);
    }
  }

  function compileCase(testCase) {
    if (!record(testCase) || typeof testCase.name !== 'string' || !testCase.name.trim() || /[\r\n\0]/.test(testCase.name)) {
      throw new Error('Each workflow case needs a nonempty single-line name.');
    }
    const { name, steps, ...request } = testCase;
    if (names.has(name)) throw new Error(`Duplicate workflow case: ${name}.`);
    names.add(name);
    const label = `Case "${name}"`;
    if (!Object.hasOwn(testCase, 'steps')) {
      if (!Object.keys(request).every((key) => stepFields.includes(key))) {
        throw new Error(`${label} accepts only ${stepFields.join(', ')} with its name.`);
      }
      return { name, ...compileStep(request, label) };
    }
    if (Object.keys(request).length || !Array.isArray(steps) || !steps.length) {
      throw new Error(`${label} must have a nonempty steps array and no other fields besides its name.`);
    }
    return { name, steps: steps.map((step, index) => {
      const stepLabel = `${label} step ${index + 1}`;
      if (!record(step) || !Object.keys(step).every((key) => stepFields.includes(key))) {
        throw new Error(`${stepLabel} accepts only ${stepFields.join(', ')}.`);
      }
      return compileStep(step, stepLabel);
    }) };
  }
  return cases.map((testCase, index) => {
    try {
      return compileCase(testCase);
    } catch (error) {
      throw withPdSourceLocation(error, sourceLocations[index]);
    }
  });
}

function resolveParameters(value, scope, context, allowLocal = false) {
  if (!scope.size || value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  if (!Array.isArray(value) && entries.length === 1 && entries[0][0] === '$param') {
    const name = value.$param;
    if (!scope.has(name)) throw new Error(`Unknown parameter ${name} in ${context}.`);
    const resolved = scope.get(name);
    if (resolved instanceof LocalPdName && !allowLocal) {
      throw new Error(`Local Pd names can only be used as object arguments or whole subflow bindings in ${context}.`);
    }
    return resolved;
  }
  const resolved = entries.map(([key, item]) => [key, resolveParameters(item, scope, context)]);
  if (resolved.some(([, item]) => item === unbound)) return unbound;
  return Array.isArray(value) ? resolved.map(([, item]) => item) : Object.fromEntries(resolved);
}

function resolveAtomOrBinding(value, scope, path, context) {
  if (!record(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, '$local')) {
    return resolveParameters(value, scope, context, true);
  }
  if (!identifier(value.$local)) {
    throw new Error(`Invalid local Pd name in ${context}.`);
  }
  return new LocalPdName(path, value.$local);
}

function namedPorts(definition, kind, name) {
  const ports = definition[kind] ?? [];
  if (!Array.isArray(ports) || !ports.every(identifier) || new Set(ports).size !== ports.length) {
    throw new Error(`Subflow ${name} needs unique ${kind} identifiers.`);
  }
  return ports;
}

function resolvePort(value, node, direction, id) {
  // Some uninstantiated subflows only know their port names after parameter binding.
  if (direction === node.deferredPorts && identifier(value)) return value;
  const names = (node.names ?? node.ports?.names)?.[direction];
  const index = typeof value === 'string' ? names?.indexOf(value) : value;
  if (!Number.isSafeInteger(index) || index < 0 || index >= (node.ports?.[direction] ?? Infinity)) {
    throw new Error(`Invalid ${direction === 'inlets' ? 'inlet' : 'outlet'} ${value} on ${id}.`);
  }
  return index;
}

function importPaths(spec) {
  const imports = spec.imports === undefined ? {} : spec.imports;
  if (!record(imports)) throw new Error('Workflow imports must be an object keyed by alias.');
  return Object.entries(imports).map(([alias, path]) => {
    if (!identifier(alias) || !relativeFlowPath(path).endsWith('.pd-lib.json') || /[\r\n]/.test(path)) {
      throw new Error(`Invalid library import ${alias}. Use an alias and a relative .pd-lib.json path.`);
    }
    return [alias, path];
  });
}

async function loadModules(path, readSource, format) {
  const sources = new Map();
  const loaded = new Map();
  const visiting = new Set();

  async function load(path, format) {
    if (visiting.has(path)) throw new Error(`Circular library import: ${[...visiting, path].join(' → ')}.`);
    if (loaded.has(path)) return loaded.get(path);
    visiting.add(path);
    try {
      let source, spec;
      try {
        source = await readSource(path);
        spec = JSON.parse(source);
        if (spec?.format !== format) throw new Error(`Expected ${format}.`);
      } catch (error) {
        throw new Error(`Could not load ${path}: ${error.message}`);
      }
      if (format === 'pd-flow-library/v1' &&
          ((!record(spec.subflows) && !record(spec.functions) && !record(spec.shapes)) ||
            !Object.keys(spec).every((key) => ['$schema', 'format', 'imports', 'subflows', 'functions', 'shapes'].includes(key)))) {
        throw new Error(`Library ${path} needs a subflows, functions, or shapes object.`);
      }
      sources.set(path, source);
      const base = path.slice(0, path.lastIndexOf('/') + 1);
      const imports = new Map();
      for (const [alias, dependency] of importPaths(spec)) {
        imports.set(alias, await load(base + dependency, 'pd-flow-library/v1'));
      }
      const module = { path, spec, imports };
      loaded.set(path, module);
      return module;
    } finally {
      visiting.delete(path);
    }
  }

  const root = await load(relativeFlowPath(path), format);
  return { root, modules: [...loaded.values()], sources };
}

export async function loadFlow(path, readSource, entry = 'main.pd') {
  const { root, modules, sources } = await loadModules(path, readSource, 'pd-flow/v1');
  return { ...compileProject(root, modules, entry), sources };
}

export async function describeFlowLibrary(path, readSource) {
  const { root, modules } = await loadModules(path, readSource, 'pd-flow-library/v1');
  return compileProject(root, modules, 'main.pd');
}

export function compileFlow(spec, entry = 'main.pd') {
  if (spec?.format !== 'pd-flow/v1') throw new Error('Expected a pd-flow/v1 workflow.');
  if (importPaths(spec).length) throw new Error('Use loadFlow to compile a workflow with library imports.');
  const root = { spec, imports: new Map() };
  return compileProject(root, [root], entry);
}

function compileProject(rootModule, modules, entry) {
  const { spec } = rootModule;
  const library = spec.format === 'pd-flow-library/v1';
  relativeFlowPath(entry);
  if (!entry.endsWith('.pd')) throw new Error('The generated patch must have a .pd extension.');
  const name = entry.split('/').at(-1);
  const directory = entry.slice(0, -name.length);
  const configRoot = `flow-config/${name.slice(0, -3)}`;
  const files = new Map();
  const declarations = new Map();
  const compiled = new Set();
  const visiting = new Set();
  const requests = new Map();
  const moduleList = [...modules];
  const expandShape = compileNamedShapes(moduleList);
  const expandRootShape = (shape) => expandShape(shape, rootModule);
  function resolveExpressionShape(module, expression) {
    // Expand within the compiler's copy so the Pd patch needs only its generated assets.
    expression[2] = expandShape(expression[2], module);
    return expression[2];
  }
  const requestDeclarations = spec.hostRequests === undefined ? {} : spec.hostRequests;
  const requestContracts = compileHostRequestContracts(requestDeclarations, expandRootShape);
  const moduleIndexes = new Map(moduleList.map((module, index) => [module, index]));
  function expandFunctionShapes(module) {
    const functions = module.spec.functions === undefined ? {} : module.spec.functions;
    if (!record(functions)) return functions;
    return Object.fromEntries(Object.entries(functions).map(([name, definition]) => {
      if (!record(definition)) return [name, definition];
      try {
        const expanded = { ...definition };
        if (Object.hasOwn(expanded, 'body')) expanded.body = copySettings(expanded.body);
        if (record(definition.parameterShapes)) {
          expanded.parameterShapes = Object.fromEntries(Object.entries(definition.parameterShapes).map(([key, shape]) =>
            [key, expandShape(shape, module)]));
        }
        if (Object.hasOwn(definition, 'returnShape')) expanded.returnShape = expandShape(definition.returnShape, module);
        return [name, expanded];
      } catch (error) {
        throw new Error(`Function ${name} in ${module.path ?? 'workflow'}: ${error.message}`);
      }
    }));
  }
  const functionBundle = moduleList.map((module) => ({
    path: module.path ?? 'workflow',
    imports: Object.fromEntries([...module.imports].map(([alias, source]) => [alias, moduleIndexes.get(source)])),
    functions: expandFunctionShapes(module),
  }));
  const resolveFunction = compileFunctionLibrary(functionBundle, (index, expression) =>
    resolveExpressionShape(moduleList[index], expression));

  for (const module of moduleList) {
    const definitions = module.spec.subflows ?? {};
    if (!record(definitions)) throw new Error('Workflow subflows must be an object keyed by name.');
    const local = new Map();
    for (const [name, definition] of Object.entries(definitions)) {
      if (!identifier(name) || !record(definition)) throw new Error(`Invalid subflow: ${name}.`);
      const names = { inlets: namedPorts(definition, 'inlets', name), outlets: namedPorts(definition, 'outlets', name) };
      function readPortShapes(field, ports) {
        const declared = definition[field] === undefined ? {} : definition[field];
        if (!record(declared)) throw new Error(`Subflow ${name} needs an object for ${field}.`);
        return new Map(Object.entries(declared).map(([port, shape]) => {
          if (!ports.includes(port)) throw new Error(`Unknown port ${port} in ${field} of subflow ${name}.`);
          try {
            const expanded = expandShape(shape, module);
            compileDataShape(expanded);
            return [port, expanded];
          } catch (error) {
            throw new Error(`Port ${port} in ${field} of subflow ${name}: ${error.message}`);
          }
        }));
      }
      const inletShapes = readPortShapes('inletShapes', names.inlets);
      const outletShapes = readPortShapes('outletShapes', names.outlets);
      const parameters = new Map();
      if (Object.hasOwn(definition, 'parameters')) {
        if (!record(definition.parameters)) throw new Error(`Parameters for subflow ${name} must be an object.`);
        for (const [key, parameter] of Object.entries(definition.parameters)) {
          if (!identifier(key) || !record(parameter) ||
              Object.keys(parameter).some((field) => !['default', 'shape'].includes(field))) {
            throw new Error(`Invalid parameter declaration ${key} in subflow ${name}.`);
          }
          let validate, shape;
          if (Object.hasOwn(parameter, 'shape')) {
            try {
              shape = expandShape(parameter.shape, module);
              validate = compileDataShape(shape);
              if (Object.hasOwn(parameter, 'default')) validate(parameter.default);
            } catch (error) {
              throw new Error(`Parameter ${key} in subflow ${name}: ${error.message}`);
            }
          }
          parameters.set(key, { ...parameter, shape, validate });
        }
      }
      local.set(name, { name, module, definition, names, parameters, inletShapes, outletShapes });
    }
    declarations.set(module, local);
  }

  function lookup(ref, module) {
    if (typeof ref !== 'string') return;
    const [first, imported, ...extra] = ref.split('/');
    if (extra.length) return;
    return imported === undefined ? declarations.get(module).get(first) :
      declarations.get(module.imports.get(first))?.get(imported);
  }

  function subflow(declaration, bindings, path, scope, checkOnly, declarationOnly = false) {
    const { name, module, definition, names, parameters, inletShapes, outletShapes } = declaration;
    if (visiting.has(declaration)) {
      throw new Error(`Recursive subflow: ${[...visiting, declaration].map(({ name }) => name).join(' → ')}.`);
    }
    const context = path.length ? `subflow ${name} at ${path.join('/')}` : `subflow ${name}`;
    if (!record(bindings)) throw new Error(`Bindings for ${context} must be an object.`);
    for (const key of Object.keys(bindings)) {
      if (!parameters.has(key)) throw new Error(`Unknown parameter ${key} for ${context}.`);
    }
    const values = new Map();
    for (const [key, parameter] of parameters) {
      if (Object.hasOwn(bindings, key)) {
        const value = resolveAtomOrBinding(bindings[key], scope, path.slice(0, -1), context);
        if (value !== unbound && parameter.validate) {
          try {
            parameter.validate(value instanceof LocalPdName ? value.symbol : value);
          } catch (error) {
            throw new Error(`Parameter ${key} for ${context}: ${error.message}`);
          }
        }
        values.set(key, value);
      } else if (Object.hasOwn(parameter, 'default')) values.set(key, parameter.default);
      else if (declarationOnly) values.set(key, unbound);
      else throw new Error(`Missing parameter ${key} for ${context}.`);
    }
    const library = module === rootModule ? '' : `libraries/${module.path}/`;
    const namespace = parameters.size ? `instances/${path.join('/')}/` : `${library}subflows/${name}/`;
    visiting.add(declaration);
    if (!checkOnly) compiled.add(declaration);
    try {
      return compileCanvas(definition, {
        name, names, inletShapes, outletShapes, path, namespace, scope: values, checkOnly, module,
      });
    } finally {
      visiting.delete(declaration);
    }
  }

  function compileCanvas(graph, {
    name: subflowName, names, inletShapes, outletShapes, path = [], namespace = '', scope = new Map(), checkOnly,
    module = rootModule,
  } = {}) {
    const context = subflowName ? `subflow ${subflowName}${scope.size && path.length ? ` at ${path.join('/')}` : ''}` : 'workflow';
    if (!Array.isArray(graph.nodes) || !Array.isArray(graph.links)) {
      throw new Error(`Expected nodes and links arrays in ${context}.`);
    }
    const lines = [subflowName ? `#N canvas 80 80 970 690 ${subflowName} 0;` : '#N canvas 80 80 970 690 12;'];
    const nodes = new Map();
    const children = [];
    const cords = [];
    const automaticLayout = graph.nodes.every((node) => node?.at == null);
    const boxLines = new Map();
    const firstRow = inletShapes?.size ? 104 : names ? 80 : 40;
    let bottom = 128;

    function manifestError(error, section, index, field) {
      const prefix = subflowName ? childPointer('/subflows', subflowName) : '';
      const pointer = `${prefix}/${section}/${index}`;
      error.manifest ??= { file: module.path, pointer: field === undefined ? pointer : childPointer(pointer, field) };
      return error;
    }

    function emitPort(id, box, x, y) {
      if (nodes.has(id)) throw new Error(`Duplicate node or port ${id} in ${context}.`);
      if (!coordinate(x)) throw new Error(`Too many ports in ${context}.`);
      const ports = box === 'inlet' ? { inlets: 0, outlets: 1 } : { inlets: 1, outlets: 0 };
      const shape = box === 'inlet' ? inletShapes.get(id) : outletShapes.get(id);
      const shapes = shape ? (box === 'inlet' ? { outlets: [shape] } : { inlets: [shape] }) : undefined;
      nodes.set(id, { index: nodes.size, ports, shapes });
      lines.push(`#X obj ${x} ${y} ${box} ${id};`);
    }

    names?.inlets.forEach((id, index) => emitPort(id, 'inlet', 48 + 120 * index, 24));
    function emitNode(node, index) {
      if (!identifier(node?.id) || nodes.has(node.id)) {
        throw new Error(`Each node and port in ${context} needs a unique identifier: ${node?.id}`);
      }
      const position = automaticLayout ? [48, firstRow] :
        node.at ?? [48 + 230 * Math.floor(index / 11), firstRow + 48 * (index % 11)];
      if (!Array.isArray(position) || position.length !== 2 || !position.every(coordinate)) {
        throw manifestError(new Error(`Invalid position for ${node.id}.`), 'nodes', index, 'at');
      }
      const [x, y] = position;
      bottom = Math.max(bottom, y);
      const rawArgs = node.args ?? [];
      if (!Array.isArray(rawArgs)) throw new Error(`Arguments for ${node.id} must be an array.`);
      const kind = node.kind ?? 'obj';
      if (!['obj', 'msg', 'text'].includes(kind)) throw new Error(`Invalid box kind for ${node.id}.`);
      const descriptor = { index: nodes.size };
      nodes.set(node.id, descriptor);
      if (Object.hasOwn(node, 'subflow')) {
        if (kind !== 'obj' || Object.hasOwn(node, 'box') || Object.hasOwn(node, 'config') || rawArgs.length) {
          throw new Error(`A subflow instance takes a subflow name and no box, arguments, or config: ${node.id}.`);
        }
        const declaration = lookup(node.subflow, module);
        if (!declaration) throw new Error(`Unknown subflow: ${node.subflow} in ${context}.`);
        const child = subflow(declaration, Object.hasOwn(node, 'with') ? node.with : {}, [...path, node.id], scope, checkOnly);
        descriptor.names = child.names;
        descriptor.ports = { inlets: child.names.inlets.length, outlets: child.names.outlets.length };
        descriptor.shapes = {
          inlets: child.names.inlets.map((name) => declaration.inletShapes.get(name)),
          outlets: child.names.outlets.map((name) => declaration.outletShapes.get(name)),
        };
        children.push({ child, id: node.id, index: descriptor.index });
        for (const line of child.lines) lines.push(line);
        if (automaticLayout) boxLines.set(node.id, lines.length);
        lines.push(`#X restore ${x} ${y} pd ${declaration.name};`);
        return;
      }
      if (Object.hasOwn(node, 'with')) throw new Error(`Use with only on a subflow instance: ${node.id} in ${context}.`);
      const nodeContext = `${node.id} in ${context}`;
      const args = rawArgs.map((arg) => {
        const value = resolveAtomOrBinding(arg, scope, path, nodeContext);
        if (!(value instanceof LocalPdName)) return value;
        if (kind !== 'obj') throw new Error(`Local Pd names require object arguments in ${nodeContext}.`);
        return value.symbol;
      });
      const atoms = [];
      const configurablePorts = configurablePortBoxes.has(node.box);
      if (kind === 'obj') {
        if (typeof node.box !== 'string' || /\s/.test(node.box)) throw new Error(`Expected an object name for ${node.id}.`);
        if (names && ['inlet', 'inlet~', 'outlet', 'outlet~'].includes(node.box)) {
          throw new Error(`Declare ports in the inlets and outlets lists for ${context}.`);
        }
        atoms.push(atom(node.box));
        try {
          if (!(configurablePorts && Object.hasOwn(node, 'config'))) {
            descriptor.ports = dataBoxPorts(node.box, args.includes(unbound) ? undefined : args);
          }
          if (!checkOnly && hostRequestBoxes.has(node.box)) {
            const [name] = args;
            if (!requests.has(name)) requests.set(name, []);
            requests.get(name).push({ path, node: node.id, box: node.box });
          }
        } catch (error) {
          throw new Error(`${node.id} in ${context}: ${error.message}`);
        }
      } else if (kind === 'text') descriptor.ports = { inlets: 0, outlets: 0 };
      else descriptor.ports = { inlets: 1, outlets: 1 };
      if (Object.hasOwn(node, 'config')) {
        if (kind !== 'obj' || !node.box.startsWith('data/') || args.length) {
          throw manifestError(new Error(`Use config only on a data object with no box arguments: ${node.id}`),
            'nodes', index, 'config');
        }
        let config;
        try {
          config = resolveParameters(node.config, scope, nodeContext);
          if (config === unbound) {
            if (checkOnly && configurablePorts) {
              descriptor.ports = dataBoxPorts(node.box);
              descriptor.deferredPorts = node.box === 'data/record' ? 'inlets' : 'outlets';
            }
            return;
          }
          if (shapeDataBoxes.has(node.box)) {
            const wrapped = node.box === 'data/validate' && record(config) && Object.hasOwn(config, 'shape');
            const shape = expandShape(wrapped ? config.shape : config, module);
            config = wrapped ? { ...config, shape } : shape;
            descriptor.shapes = node.box === 'data/assert' ? { inlets: [shape], outlets: [shape] } : { outlets: [shape] };
          }
          if (fileConfigOps.has(node.box)) config = copySettings(config);
          let usesFunctions = false;
          const moduleIndex = moduleIndexes.get(module);
          const compile = (expression) => compileExpression(expression, (name) => {
            const resolved = resolveFunction(moduleIndex, name);
            if (resolved) usesFunctions = true;
            return resolved;
          }, (expression) => resolveExpressionShape(module, expression));
          const prepared = prepareDataConfig(node.box, config, compile);
          if (configurablePorts) {
            descriptor.ports = configuredDataPorts(node.box, prepared);
            atoms.push(atom(prepared.names.length), '-ports', ...prepared.names.map(atom));
          }
          if (fileConfigOps.has(node.box)) {
            const path = `${configRoot}/${namespace}${node.id}.json`;
            if (usesFunctions) {
              const functionPath = `${configRoot}/libraries/functions.json`;
              if (!checkOnly && !files.has(directory + functionPath)) {
                files.set(directory + functionPath, jsonSettings(functionBundle));
              }
              atoms.push('-functions', atom('@' + functionPath), atom(moduleIndex));
            }
            if (!checkOnly) files.set(directory + path, jsonSettings(config));
            atoms.push(atom('@' + path));
          } else if (['data/read', 'data/read-lines', 'data/write'].includes(node.box)) {
            const { path, format, delimiter, indexed } = prepared;
            if (format) atoms.push('-format', format);
            if (delimiter) atoms.push('-delimiter', delimiter);
            if (indexed) atoms.push('-indexed');
            atoms.push(atom(path));
          } else if (config !== '') atoms.push(atom(config));
        } catch (error) {
          const failure = manifestError(new Error(`${node.id} in ${context}: ${error.message}`, { cause: error }),
            'nodes', index, 'config');
          failure.manifest.pointer = expressionErrorPointer(error, config, node.config, failure.manifest.pointer) ??
            failure.manifest.pointer;
          throw failure;
        }
      }
      const argumentsForBox = kind === 'text'
        ? args.flatMap((value) => typeof value === 'string' ? value.trim().split(/ +/).filter(Boolean) : [value])
        : args;
      atoms.push(...argumentsForBox.filter((value) => value !== unbound).map(atom));
      if (automaticLayout) boxLines.set(node.id, lines.length);
      lines.push(`#X ${kind} ${x} ${y}${atoms.length ? ' ' + atoms.join(' ') : ''};`);
    }
    for (const [index, node] of graph.nodes.entries()) {
      try {
        emitNode(node, index);
      } catch (error) {
        throw manifestError(error, 'nodes', index);
      }
    }
    if (automaticLayout) {
      const coordinates = /^#X (\w+) \d+ \d+/;
      const widths = new Map(Array.from(boxLines, ([id, line]) => [
        id, (lines[line].replace(coordinates, '').length + 1) * 8,
      ]));
      const positions = layoutFlow(widths, graph.links, firstRow);
      // Fall back to the original grid when a very large graph exceeds Pd coordinates.
      const fits = [...positions.values()].every(([x, y]) => coordinate(x) && y <= 32679);
      for (const [index, [id, line]] of [...boxLines].entries()) {
        const [x, y] = fits ? positions.get(id) : [48 + 230 * Math.floor(index / 11), firstRow + 48 * (index % 11)];
        if (!coordinate(x)) throw new Error(`Invalid position for ${id}.`);
        lines[line] = lines[line].replace(coordinates, `#X $1 ${x} ${y}`);
        bottom = Math.max(bottom, y);
      }
    }
    const outletY = Math.min(32767, bottom + (outletShapes?.size ? 88 : 64));
    names?.outlets.forEach((id, index) => emitPort(id, 'outlet', 48 + 120 * index, outletY));

    function emitAssertions(ports, shapes, kind, y) {
      const assertions = new Map();
      ports?.forEach((port, index) => {
        if (!shapes.has(port)) return;
        const base = `assert-${kind}-${port}`;
        let id = base;
        for (let suffix = 2; nodes.has(id); suffix++) id = `${base}-${suffix}`;
        const position = nodes.size;
        const configPath = `${configRoot}/${namespace}${id}.json`;
        if (!checkOnly) files.set(directory + configPath, jsonSettings(shapes.get(port)));
        lines.push(`#X obj ${48 + 120 * index} ${y} data/assert ${atom('@' + configPath)}, f 14;`);
        nodes.set(id, { index: position, ports: dataBoxPorts('data/assert', []) });
        assertions.set(port, position);
      });
      return assertions;
    }
    const assertInlets = emitAssertions(names?.inlets, inletShapes, 'inlet', 50);
    const assertOutlets = emitAssertions(names?.outlets, outletShapes, 'outlet', outletY - 47);

    function connect(cord) {
      cords.push(cord);
      lines.push(`#X connect ${Object.values(cord).join(' ')};`);
    }

    const seen = new Set();
    function emitLink(link, index) {
      if (!Array.isArray(link) || link.length < 2 || link.length > 4) throw new Error(`Invalid link in ${context}.`);
      const [from, to, outlet = 0, inlet = 0] = link;
      const source = nodes.get(from), target = nodes.get(to);
      if (!source || !target) {
        throw manifestError(new Error(`Unknown node in ${context} link: ${from} → ${to}`), 'links', index, source ? 1 : 0);
      }
      function port(value, node, direction, id, field) {
        try {
          return resolvePort(value, node, direction, id);
        } catch (error) {
          // An omitted port has no entry to point at in the source array.
          throw manifestError(error, 'links', index, field < link.length ? field : undefined);
        }
      }
      const outletIndex = port(outlet, source, 'outlets', from, 2);
      const inletIndex = port(inlet, target, 'inlets', to, 3);
      const produced = source.shapes?.outlets?.[outletIndex];
      const expected = target.shapes?.inlets?.[inletIndex];
      const conflict = produced && expected && shapeConflict(produced, expected);
      if (conflict) {
        const sourceTypes = shapeTypes(produced);
        const targetTypes = shapeTypes(expected);
        const outletName = (source.names ?? source.ports?.names)?.outlets?.[outletIndex];
        const inletName = (target.names ?? target.ports?.names)?.inlets?.[inletIndex];
        const display = (types) => [...types].filter((type) => type !== 'integer' || !types.has('number')).join(' or ') || 'no values';
        const error = new Error(`Incompatible link in ${context}: ${from} outlet ${outletName ?? outletIndex} emits ` +
          `${display(sourceTypes)}, and ${to} inlet ${inletName ?? inletIndex} accepts ${display(targetTypes)}. ${conflict}`);
        error.link = { path: [...path], from, to, outlet: outletIndex, inlet: inletIndex, outletName, inletName };
        throw error;
      }
      const cord = {
        from: assertInlets.get(from) ?? source.index, outlet: outletIndex,
        to: assertOutlets.get(to) ?? target.index, inlet: inletIndex,
      };
      const connection = Object.values(cord).join(' ');
      if (seen.has(connection)) throw new Error(`Duplicate link in ${context}: ${from} → ${to}`);
      seen.add(connection);
      connect(cord);
    }
    for (const [index, link] of graph.links.entries()) {
      try {
        emitLink(link, index);
      } catch (error) {
        throw manifestError(error, 'links', index);
      }
    }
    for (const [port, index] of assertInlets) {
      connect({ from: nodes.get(port).index, outlet: 0, to: index, inlet: 0 });
    }
    for (const [port, index] of assertOutlets) {
      connect({ from: index, outlet: 0, to: nodes.get(port).index, inlet: 0 });
    }
    const portNames = [...nodes.values()].map((node) => node.names ?? node.ports?.names);
    const portShapes = [...nodes.values()].map((node) => {
      if (!node.shapes) return undefined;
      return Object.fromEntries(Object.entries(node.shapes).filter(([, shapes]) => shapes.some(Boolean)).map(
        ([direction, shapes]) => [direction, shapes.map((shape) => shape ? shapeSchema(shape) : null)],
      ));
    });
    return { lines, cords, children, names, ids: [...nodes.keys()], portNames, portShapes };
  }

  const root = library ? undefined : compileCanvas(spec);
  for (const local of declarations.values()) {
    for (const declaration of local.values()) {
      if (!compiled.has(declaration)) subflow(declaration, {}, [], new Map(), true, true);
    }
  }
  if (library) {
    const { functions } = functionBundle[moduleIndexes.get(rootModule)];
    return structuredClone({
      format: 'pd-flow-library-interface/v1',
      subflows: Object.fromEntries([...declarations.get(rootModule)].map(([name, declaration]) => [
        name, {
          ...declaration.names,
          ...(declaration.inletShapes.size ? { inletShapes: Object.fromEntries([...declaration.inletShapes].map(([key, shape]) =>
            [key, shapeSchema(shape)])) } : {}),
          ...(declaration.outletShapes.size ? { outletShapes: Object.fromEntries([...declaration.outletShapes].map(([key, shape]) =>
            [key, shapeSchema(shape)])) } : {}),
          parameters: Object.fromEntries([...declaration.parameters].map(([key, parameter]) => {
            const contract = { required: !Object.hasOwn(parameter, 'default') };
            if (!contract.required) contract.default = parameter.default;
            if (parameter.shape !== undefined) contract.shape = shapeSchema(parameter.shape);
            return [key, contract];
          })),
        },
      ])),
      functions: Object.fromEntries(Object.entries(functions).map(([name, { parameters, parameterShapes, returnShape }]) => [
        name, {
          parameters,
          ...(parameterShapes ? { parameterShapes: Object.fromEntries(Object.entries(parameterShapes).map(([key, shape]) =>
            [key, shapeSchema(shape)])) } : {}),
          ...(returnShape !== undefined ? { returnShape: shapeSchema(returnShape) } : {}),
        },
      ])),
      shapes: Object.fromEntries(Object.keys(spec.shapes ?? {}).map((name) =>
        [name, shapeSchema(expandShape({ $shape: name }, rootModule))])),
    });
  }
  files.set(entry, root.lines.join('\n') + '\n');
  const checks = [];
  function checkCanvas(canvas, path, names) {
    checks.push({ path, names, cords: canvas.cords, ids: canvas.ids, portNames: canvas.portNames, portShapes: canvas.portShapes });
    for (const { child, id, index } of canvas.children) checkCanvas(child, [...path, index], [...names, id]);
  }
  checkCanvas(root, [], []);
  const inputs = fileList(spec.inputs);
  function expandOperation(operation) {
    if (!record(operation)) return operation;
    const expanded = { ...operation };
    if (record(operation.runtimeInputs)) {
      expanded.runtimeInputs = Object.fromEntries(Object.entries(operation.runtimeInputs).map(([key, input]) => {
        if (!record(input)) return [key, input];
        const { receiver, delivery, default: defaultValue, ...shape } = input;
        const declaration = { ...expandShape(shape, rootModule) };
        if (Object.hasOwn(input, 'receiver')) declaration.receiver = receiver;
        if (Object.hasOwn(input, 'delivery')) declaration.delivery = delivery;
        if (Object.hasOwn(input, 'default')) declaration.default = defaultValue;
        return [key, declaration];
      }));
    }
    if (record(operation.returns)) {
      expanded.returns = Object.fromEntries(Object.entries(operation.returns).map(([key, shape]) =>
        [key, expandShape(shape, rootModule)]));
    }
    if (record(operation.outputs)) {
      expanded.outputs = Object.fromEntries(Object.entries(operation.outputs).map(([path, shape]) =>
        [path, expandShape(shape, rootModule)]));
    }
    if (record(operation.runtimeFiles)) {
      expanded.runtimeFiles = Object.fromEntries(Object.entries(operation.runtimeFiles).map(([path, settings]) => [
        path, record(settings) && Object.hasOwn(settings, 'shape') ?
          { ...settings, shape: expandShape(settings.shape, rootModule) } : settings,
      ]));
    }
    return expanded;
  }
  const workflowSpec = expandOperation(spec);
  if (record(spec.operations)) {
    workflowSpec.operations = Object.fromEntries(Object.entries(spec.operations).map(([key, operation]) =>
      [key, expandOperation(operation)]));
  }
  const workflow = runtimeInterface(workflowSpec);
  const cases = compileCases(spec.cases, workflow);
  const runtimeMetadata = {
    description: spec.description, trigger: spec.trigger, ticks: spec.ticks, outputs: workflowSpec.outputs,
    binaryOutputs: spec.binaryOutputs, freshOutputs: spec.freshOutputs, sampleRate: workflow.sampleRate, audioChannels: workflow.audioChannels,
    runtimeInputs: workflowSpec.runtimeInputs, runtimeFiles: workflowSpec.runtimeFiles,
    returns: workflowSpec.returns, inputOrder: workflow.contract.inputOrder,
    operations: workflowSpec.operations && Object.fromEntries([...workflow.operations].map(([name, operation]) =>
      [name, { ...workflowSpec.operations[name], inputOrder: operation.contract.inputOrder }])),
  };
  if (hasDefaultOperation(workflow) || workflow.operations.size) {
    files.set(runtimeInputsPath(entry), JSON.stringify({
      format: 'pd-flow-inputs/v1', ...runtimeMetadata,
    }, null, 2) + '\n');
  }
  for (const name of requestContracts.keys()) {
    if (!requests.has(name)) requests.set(name, []);
  }
  const hostRequests = Array.from(requests, ([name, sites]) => ({ name, sites, ...requestContracts.get(name)?.schema }));
  const runtimeSpec = {
    ...runtimeMetadata,
    cases: spec.cases,
    hostRequests: Object.fromEntries(Object.entries(requestDeclarations).map(([name, contract]) => [name, {
      ...contract, input: expandRootShape(contract.input), reply: expandRootShape(contract.reply),
    }])),
  };
  return { entry, files, inputs, ...workflow, cases, cords: root.cords, checks, hostRequests, requestContracts, runtimeSpec };
}
