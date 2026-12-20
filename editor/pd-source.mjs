import { configurablePortBoxes, configuredPortArguments, fileConfigOps, pdDataLibraries } from './data-config.mjs';
import { isReturnName } from './flow-inputs.mjs';
import { parsePdGroups, parsePdSourceAtom } from './pd-atoms.mjs';
import { literalPdOperand, parsePdOperand } from './pd-expression.mjs';
import { parsePdShapeForm } from './pd-shape.mjs';
import { withPdSourceLocation } from './workflow-errors.mjs';

export function pdStatements(text) {
  // Pd treats a semicolon preceded by an unpaired backslash as part of an atom.
  return text.matchAll(/(?:\\[\s\S]|[^\\;])+;|;/g);
}

export function unescapePdAtom(atom) {
  return atom.replace(/\\([\s\S])/g, '$1');
}

export function pdStatementTokens(body) {
  const tokens = body.match(/(?:\\[\s\S]|[^\\\s,;])+|,/g) ?? [];
  const width = tokens.indexOf(',');
  if (width !== -1) tokens.length = width;
  return tokens;
}

function workflowJson(source, label) {
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`Invalid ${label}: ${error.message}`);
  }
}

function inputDeclaration(value, readShape) {
  if (Array.isArray(value)) {
    const [name, form, fallback] = value;
    if (value.length < 2 || value.length > 3 || (fallback !== undefined &&
        (!Array.isArray(fallback) || fallback.length !== 2 || !['default', 'default-literal'].includes(fallback[0]) ||
          (fallback[0] === 'default' && typeof fallback[1] !== 'string')))) {
      throw new Error('@workflow shaped inputs use ( name shape ) with an optional ( default JSON ) or ( default-literal value ).');
    }
    return { name, shape: readShape(form), initial: fallback?.[1], literal: fallback?.[0] === 'default-literal' };
  }
  const input = /^([a-zA-Z][\w-]*)(?::([a-z]+))?(?:=([\s\S]+))?$/.exec(value);
  if (!input) throw new Error('@workflow inputs use name[:type][=JSON].');
  const [, name, type = 'json', initial] = input;
  return { name, shape: { type }, initial };
}

function workflowInput(runtime, value, delivery, readShape) {
  const { name, shape, initial, literal } = inputDeclaration(value, readShape);
  const declarations = runtime.runtimeInputs ??= {};
  if (Object.hasOwn(declarations, name)) throw new Error(`Duplicate @workflow input: ${name}.`);
  const settings = { ...shape, delivery };
  const label = `default for @workflow input ${name}`;
  if (initial !== undefined) settings.default = literal ? workflowLiteral(initial, label) : workflowJson(initial, label);
  declarations[name] = settings;
}

function sourceAtoms(form) {
  return Array.isArray(form) ? form.map(sourceAtoms) : parsePdSourceAtom(form);
}

function workflowLiteral(form, label) {
  return literalPdOperand(parsePdOperand(sourceAtoms(form)), label);
}

function workflowExpectation(form, label) {
  return Array.isArray(form) ? workflowLiteral(form, label) : workflowJson(form, label);
}

function workflowShape(form) {
  return parsePdShapeForm(sourceAtoms(form));
}

function workflowResult(runtime, field, value, readShape) {
  const previous = runtime[field] ?? [];
  if (typeof value === 'string' && Array.isArray(previous)) {
    previous.push(value);
    runtime[field] = previous;
    return;
  }
  if (Array.isArray(value) && value.length !== 2) throw new Error('A shaped result uses ( name shape ).');
  const [name, form] = Array.isArray(value) ? value : [value, 'json'];
  const declarations = Array.isArray(previous) ? Object.fromEntries(previous.map((key) => [key, { type: 'json' }])) : previous;
  if (Object.hasOwn(declarations, name)) throw new Error(`Duplicate workflow result: ${name}.`);
  runtime[field] = { ...declarations, [name]: readShape(form) };
}

function workflowFile(runtime, value, readShape) {
  const previous = runtime.runtimeFiles ?? [];
  if (typeof value === 'string' && Array.isArray(previous)) {
    previous.push(value);
    runtime.runtimeFiles = previous;
    return;
  }
  const declarations = Array.isArray(previous) ? Object.fromEntries(previous.map((path) => [path, null])) : previous;
  const [path, form, ...options] = Array.isArray(value) ? value : [value];
  if (Array.isArray(value) && value.length < 2) throw new Error('A shaped input file uses ( path shape ).');
  if (Object.hasOwn(declarations, path)) throw new Error(`Duplicate workflow file input: ${path}.`);
  const settings = Array.isArray(value) ? { shape: readShape(form) } : null;
  for (const option of options) {
    if (!Array.isArray(option) || option.length !== 2 ||
        !['format', 'delimiter'].includes(option[0]) || typeof option[1] !== 'string') {
      throw new Error('A shaped input file accepts ( format name ) or ( delimiter name ).');
    }
    const [name, argument] = option;
    if (Object.hasOwn(settings, name)) throw new Error(`Duplicate workflow file setting: ${name}.`);
    settings[name] = argument;
  }
  runtime.runtimeFiles = { ...declarations, [path]: settings };
}

function workflowRequest(runtime, value, readShape) {
  if (!Array.isArray(value) || value.length !== 3 || !isReturnName(value[0])) {
    throw new Error('@workflow request uses ( name input-shape reply-shape ).');
  }
  const [name, input, reply] = value;
  const requests = runtime.hostRequests ??= {};
  if (Object.hasOwn(requests, name)) throw new Error(`Duplicate workflow request: ${name}.`);
  requests[name] = { input: readShape(input), reply: readShape(reply) };
}

function workflowRequestFixture(value, label, reject) {
  if (!Array.isArray(value) || value.length !== 3 || !isReturnName(value[0])) {
    throw new Error(`${label} uses request ( name input reply ) or request-error ( name input message ).`);
  }
  const [name, source, response] = value;
  const input = workflowLiteral(source, `${label} request input`);
  const reply = workflowLiteral(response, `${label} request ${reject ? 'error' : 'reply'}`);
  if (!reject) return { name, input, reply };
  if (typeof reply !== 'string') throw new Error(`${label} request-error expects a string message.`);
  return { name, input, error: reply };
}

function workflowStep(atoms, label) {
  if (!atoms.length || atoms.length % 2) {
    throw new Error(`${label} expects operation, input, file, request, request-error, expect, expect-error, or expect-audio pairs.`);
  }
  const input = new Map();
  const files = new Map();
  const expect = new Map();
  const fields = new Map([['input', input], ['file', files], ['expect', expect]]);
  let operation;
  let expectError;
  let expectAudio;
  let requests;
  for (let index = 0; index < atoms.length; index += 2) {
    const setting = atoms[index];
    const value = atoms[index + 1];
    if (setting === 'operation') {
      if (operation !== undefined) throw new Error(`${label} can select one operation per step.`);
      if (Array.isArray(value)) throw new Error(`${label} operation expects a name.`);
      operation = value;
      continue;
    }
    if (setting === 'expect-error') {
      if (expectError !== undefined) throw new Error(`${label} can declare one expected error per step.`);
      const expected = workflowExpectation(value, `${label} expected error`);
      expectError = typeof expected === 'string' ? { message: expected } : expected;
      continue;
    }
    if (setting === 'expect-audio') {
      if (expectAudio !== undefined) throw new Error(`${label} can declare one audio expectation per step.`);
      expectAudio = workflowExpectation(value, `${label} audio expectation`);
      continue;
    }
    if (setting === 'request' || setting === 'request-error') {
      (requests ??= []).push(workflowRequestFixture(value, label, setting === 'request-error'));
      continue;
    }
    const entries = fields.get(setting);
    const literal = Array.isArray(value);
    const equals = literal ? -1 : value.indexOf('=');
    if (!entries || (literal ? setting === 'file' || value.length !== 2 : equals < 1 || equals === value.length - 1)) {
      throw new Error(`${label} uses input ( name value ), file input=fixture, request ( name input reply ), request-error, expect ( result value ), expect-error, or expect-audio. Input and expect also accept name=JSON.`);
    }
    const [key, content] = literal ? value : [value.slice(0, equals), value.slice(equals + 1)];
    if (entries.has(key)) throw new Error(`Duplicate ${label} ${setting}: ${key}.`);
    const entryLabel = `${label} ${setting} ${key}`;
    entries.set(key, literal ? workflowLiteral(content, entryLabel) :
      setting === 'file' ? content : workflowJson(content, entryLabel));
  }
  const call = { operation, input: Object.fromEntries(input), files: Object.fromEntries(files), expectAudio,
    ...(requests && { requests }) };
  if (expectError !== undefined) {
    if (expect.size) throw new Error(`${label} must use either expect or expect-error.`);
    return { ...call, expectError };
  }
  if (!expect.size && operation === undefined && expectAudio === undefined) throw new Error(`${label} needs at least one expected result.`);
  return { ...call, expect: Object.fromEntries(expect) };
}

function workflowCase([name, ...tokens]) {
  if (!name) throw new Error('@test expects a case name.');
  const atoms = parsePdGroups(tokens);
  const steps = [];
  let start = 0;
  for (let index = 0; index < atoms.length;) {
    if (atoms[index] === 'then') {
      steps.push(workflowStep(atoms.slice(start, index), `@test ${name} step ${steps.length + 1}`));
      start = ++index;
    } else {
      index += 2;
    }
  }
  if (!steps.length) return { name, ...workflowStep(atoms, `@test ${name}`) };
  steps.push(workflowStep(atoms.slice(start), `@test ${name} step ${steps.length + 1}`));
  return { name, steps };
}

function statementLocation(file, text, match, offset = 0) {
  const part = match[0].replace(/^[ \t\r\n]+/, '');
  const start = offset + match.index + match[0].length - part.length;
  const lines = text.slice(0, start).split('\n');
  return { file, line: lines.length, column: lines.at(-1).length + 1, length: part.length };
}

const workflowScalarFields = new Map([
  ['trigger', ['trigger', (value) => value]],
  ['ticks', ['ticks', (value) => workflowInteger('ticks', value)]],
  ['sample-rate', ['sampleRate', (value) => workflowInteger('sample-rate', value)]],
  ['audio-channels', ['audioChannels', workflowAudioChannels]],
  ['fresh-outputs', ['freshOutputs', (value) => {
    if (value !== 'true' && value !== 'false') throw new Error('Workflow fresh-outputs expects true or false.');
    return value === 'true';
  }]],
]);

function workflowInteger(setting, value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`Workflow ${setting} needs a nonnegative integer.`);
  }
  return Number(value);
}

function workflowAudioChannels(value) {
  const [inputs, outputs, ...extra] = value.split('/');
  if (outputs === undefined || extra.length) throw new Error('Workflow audio-channels uses inputs/outputs, such as 0/2.');
  return { inputs: workflowInteger('audio inputs', inputs), outputs: workflowInteger('audio outputs', outputs) };
}

function workflowSettings(tokens, runtime, inputs, assetLocations, location, readShape) {
  const atoms = parsePdGroups(tokens);
  if (!atoms.length || atoms.length % 2) throw new Error('@workflow expects setting and value pairs.');
  for (let index = 0; index < atoms.length; index += 2) {
    const setting = atoms[index];
    const value = atoms[index + 1];
    const scalar = workflowScalarFields.get(setting);
    if (Array.isArray(value) && !['input', 'input-pd', 'input-file', 'output', 'return', 'request'].includes(setting)) {
      throw new Error(`Workflow setting ${setting} expects a single value.`);
    }
    if (scalar) {
      const [field, parse] = scalar;
      if (runtime[field] !== undefined) throw new Error(`Duplicate workflow setting: ${setting}.`);
      runtime[field] = parse(value);
    } else if (setting === 'input' || setting === 'input-pd') {
      workflowInput(runtime, value, setting === 'input' ? 'data' : 'pd', readShape);
    } else if (setting === 'asset') {
      inputs.push(value);
      assetLocations.set(value, location);
    } else if (setting === 'input-file') {
      workflowFile(runtime, value, readShape);
    } else if (setting === 'request') {
      workflowRequest(runtime, value, readShape);
    } else if (setting === 'binary-output') {
      (runtime.binaryOutputs ??= []).push(value);
    } else if (setting === 'output' || setting === 'return') {
      workflowResult(runtime, setting === 'output' ? 'outputs' : 'returns', value, readShape);
    } else {
      throw new Error(`Unknown @workflow setting: ${setting}.`);
    }
  }
}

export function* pdAnnotations(content, file) {
  const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
  let depth = 0;
  for (const match of pdStatements(text)) {
    const statement = match[0].trimStart();
    if (/^#N\s+canvas\s/.test(statement)) depth++;
    if (/^#X\s+restore\s/.test(statement)) depth--;
    if (depth !== 1) continue;
    const comment = /^#X\s+text\s+\S+\s+\S+\s+@(workflow|operation|test|function|import|shape)(?=\s|[,;])([\s\S]*);$/.exec(statement);
    if (!comment) continue;
    const [, annotation, body] = comment;
    // Pd reads the patch message and then restores its text box's binbuf.
    const atoms = pdStatementTokens(body).map((token) => unescapePdAtom(unescapePdAtom(token)));
    const location = file ? statementLocation(file, text, match) : undefined;
    yield { annotation, atoms, location };
  }
}

export function* pdBoxLibraries(content, file) {
  const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
  for (const match of pdStatements(text)) {
    const object = /^#X\s+obj\s+\S+\s+\S+\s+(data\/[^\s,;]+)\s+([\s\S]*);$/.exec(match[0].trimStart());
    if (!object || !fileConfigOps.has(object[1])) continue;
    const [, box, body] = object;
    const atoms = pdStatementTokens(body).map(unescapePdAtom);
    let libraries;
    try {
      const settings = configurablePortBoxes.has(box) ? configuredPortArguments(box, atoms).settings : atoms;
      libraries = pdDataLibraries(settings);
    } catch {
      // Pd supplies object-level diagnostics and resolves any dynamic arguments when it loads the patch.
      continue;
    }
    for (const filename of [libraries.functionFile, libraries.shapeFile]) {
      if (filename?.endsWith('.pd') && !/\$\d/.test(filename)) {
        yield { filename, location: statementLocation(file, text, match) };
      }
    }
  }
}

export function pdImportDeclarations(annotations) {
  const imports = new Map();
  for (const { annotation, atoms, location } of annotations) {
    if (annotation !== 'import') continue;
    try {
      const [alias, filename] = atoms;
      if (atoms.length !== 2 || !/^[A-Za-z_][\w-]*$/.test(alias) || !filename.endsWith('.pd')) {
        throw new Error('@import expects an alias and a .pd library path.');
      }
      if (imports.has(alias)) throw new Error(`Duplicate @import alias: ${alias}.`);
      imports.set(alias, { filename, location });
    } catch (error) {
      throw withPdSourceLocation(error, location);
    }
  }
  return imports;
}

export function pdShapeDeclarations(annotations) {
  const shapes = new Map();
  const shapeLocations = new Map();
  for (const { annotation, atoms, location } of annotations) {
    if (annotation !== 'shape') continue;
    try {
      const [name, form, ...extra] = parsePdGroups(atoms);
      if (!isReturnName(name) || form === undefined || extra.length) throw new Error('@shape expects a name and a shape.');
      if (shapes.has(name)) throw new Error(`Duplicate @shape: ${name}.`);
      shapes.set(name, workflowShape(form));
      shapeLocations.set(name, location);
    } catch (error) {
      throw withPdSourceLocation(error, location);
    }
  }
  return { shapes: Object.fromEntries(shapes), shapeLocations };
}

export function hasPdWorkflow(content) {
  for (const { annotation } of pdAnnotations(content)) {
    if (annotation === 'workflow' || annotation === 'operation' || annotation === 'test') return true;
  }
  return false;
}

export function pdWorkflowInfo(content, file, resolveShape) {
  const inputs = [];
  const runtime = {};
  const settingsLocations = [];
  const operationLocations = new Map();
  const caseLocations = [];
  const assetLocations = new Map();
  const readShape = (form) => resolveShape(workflowShape(form));
  for (const { annotation, atoms, location } of pdAnnotations(content, file)) {
    if (annotation === 'function' || annotation === 'import' || annotation === 'shape') continue;
    try {
      if (annotation === 'test') {
        (runtime.cases ??= []).push(workflowCase(atoms));
        caseLocations.push(location);
      } else if (annotation === 'operation') {
        const [name, ...settings] = atoms;
        if (!/^[a-zA-Z][\w-]*$/.test(name ?? '') || !settings.length) {
          throw new Error('@operation expects a name followed by setting and value pairs.');
        }
        const operations = runtime.operations ??= {};
        if (Object.hasOwn(operations, name)) throw new Error(`Duplicate @operation: ${name}.`);
        const operation = {};
        workflowSettings(settings, operation, inputs, assetLocations, location, readShape);
        if (operation.hostRequests) throw new Error('Declare host requests in @workflow.');
        operations[name] = operation;
        operationLocations.set(name, location);
      } else {
        workflowSettings(atoms, runtime, inputs, assetLocations, location, readShape);
        settingsLocations.push(location);
      }
    } catch (error) {
      throw withPdSourceLocation(error, location);
    }
  }
  if (inputs.length || Object.keys(runtime).length) {
    return { inputs, runtime, settingsLocations, operationLocations, caseLocations, assetLocations };
  }
}

export function pdStatementSource(files, { filename, statement }) {
  if (!filename?.startsWith('/')) return;
  // Pd leaves relative segments in the paths reported by abstraction loaders.
  const parts = [];
  for (const part of filename.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  const file = /^project-\d+\/(.+\.pd)$/.exec(parts.join('/'))?.[1];
  if (!file) return;
  const content = files.get(file);
  if (content === undefined) return;
  const text = typeof content === 'string' ? content : new TextDecoder('utf-8', { ignoreBOM: true }).decode(content);
  let offset = text.startsWith('\uFEFF') ? 1 : 0;
  if (text.startsWith('#!', offset)) offset = Math.max(offset, text.indexOf('\n', offset));
  let index = 0;
  for (const match of pdStatements(text.slice(offset))) {
    if (index++ !== statement) continue;
    return statementLocation(file, text, match, offset);
  }
}
