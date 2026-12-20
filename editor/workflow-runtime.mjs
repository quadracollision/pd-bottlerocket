import { isRecord } from './data-json.mjs';
import { compilePdLibrary } from './data-functions.mjs';
import {
  compileHostRequestContracts, compilePdMessage, encodeJSON, fileList, hasDefaultOperation, relativeFlowPath, runtimeInterface,
  validateWorkflowSteps, validateWorkflowValues, workflowInputMessages, workflowOperation,
} from './flow-inputs.mjs';
import { compileCases, loadFlow } from './pd-flow.mjs';
import { isPdReceiverName } from './pd-message.mjs';
import { hasPdWorkflow, pdAnnotations, pdBoxLibraries, pdImportDeclarations, pdStatementSource, pdStatements, pdWorkflowInfo } from './pd-source.mjs';
import { readProjectZip } from './project-zip.mjs';
import { captureWorkflowConnection, captureWorkflowDiagnostic, withPdSourceLocation, workflowError, workflowErrorDetails, workflowStepError } from './workflow-errors.mjs';

export const compiledWorkflowFilename = 'project.pd-project.json';
export const pdWorkflowContractSuffix = '.pd-contract.json';
export { validateWorkflowSteps } from './flow-inputs.mjs';
const validatePdMessage = compilePdMessage('message');

function directory(path) {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

function pdImportPath(owner, filename) {
  if (filename.startsWith('/') || /^[a-z]:/i.test(filename) || /[\\\0]/.test(filename)) {
    throw new Error(`Expected a project-relative Pd import: ${filename}.`);
  }
  const parts = directory(owner).split('/').filter(Boolean);
  for (const part of filename.split('/')) {
    if (part === '..') {
      if (!parts.length) throw new Error(`Pd import leaves the project: ${filename}.`);
      parts.pop();
    } else if (part && part !== '.') {
      parts.push(part);
    }
  }
  return relativeFlowPath(parts.join('/'));
}

export function workflowDescriptorPaths(project) {
  const standard = (path) => Number(path.split('/').at(-1) === compiledWorkflowFilename);
  return [...project.keys()].filter((path) => path.endsWith('.pd-project.json'))
    .sort((a, b) => standard(b) - standard(a) || a.split('/').length - b.split('/').length);
}

export function nativeWorkflowEntry(project) {
  const contract = [...project.keys()].find((path) => path.endsWith(pdWorkflowContractSuffix));
  if (!contract) return;
  const entry = contract.slice(0, -pdWorkflowContractSuffix.length) + '.pd';
  if (!project.has(entry)) throw new Error(`Include ${entry} with its patch contract.`);
  return { entry, contract };
}

export function embeddedWorkflowEntries(project) {
  return [...project.keys()].filter((path) => path.endsWith('.pd') && hasPdWorkflow(project.get(path)));
}

function workflowFileContents(data, path) {
  if (typeof data === 'string') return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error(`Expected text or bytes for ${path}.`);
}

function workflowFileReader(readFile) {
  const decoder = new TextDecoder();
  async function read(path) {
    return workflowFileContents(await readFile(path), path);
  }
  async function readText(source) {
    const data = await read(source);
    return typeof data === 'string' ? data : decoder.decode(data);
  }
  return { read, readText };
}

function withoutPatchLayout(statement) {
  const canvas = /^(#N canvas) -?\d+ -?\d+ -?\d+ -?\d+ (.+);$/.exec(statement);
  if (canvas) return `${canvas[1]} 0 0 0 0 ${canvas[2]};`;
  const box = /^#X (obj|msg|text|restore|floatatom|symbolatom|listbox) (-?\d+) -?\d+([\s\S]+);$/.exec(statement);
  if (!box) return statement;
  const [, kind, x, body] = box;
  // Pd derives subpatch port order from horizontal position.
  const objectName = kind === 'obj' ? body.trimStart().split(/[\s,]/, 1)[0] : '';
  const portPosition = /^(inlet~?|outlet~?)$|[\\$]/.test(objectName) ? x : '0';
  const atomWidth = kind === 'floatatom' || kind === 'symbolatom' || kind === 'listbox';
  const normalized = `#X ${kind} ${portPosition} 0${atomWidth ? body.replace(/^ -?\d+(?=\s)/, ' 0') : body};`;
  // The unescaped trailing comma starts Pd's separate box-width command.
  if (kind === 'obj' || kind === 'msg' || kind === 'text') {
    return normalized.replace(/(^|[^\\])((?:\\\\)*)(?:, f \d+)+;$/, '$1$2;');
  }
  return normalized;
}

function canonicalPatch(source, ignoreLayout = false) {
  const text = typeof source === 'string' ? source : new TextDecoder().decode(source);
  // Pd writes connections grouped by source and outlet. Within an outlet, their order is significant.
  const parts = Array.from(pdStatements(text), ([statement]) => statement);
  if (parts.join('') !== text.trimEnd()) return text;
  const canonical = [];
  let cords = [];
  function appendCords() {
    cords.sort((a, b) => a.from - b.from || a.outlet - b.outlet);
    for (const { statement } of cords) canonical.push(statement);
    cords = [];
  }
  for (const part of parts) {
    const statement = part.trim();
    if (ignoreLayout && /^#X f \d+;$/.test(statement)) continue;
    const cord = /^#X connect (\d+) (\d+) \d+ \d+;$/.exec(statement);
    if (cord) cords.push({ statement, from: Number(cord[1]), outlet: Number(cord[2]) });
    else {
      appendCords();
      canonical.push(ignoreLayout ? withoutPatchLayout(statement) : statement);
    }
  }
  appendCords();
  return canonical.join('\n');
}

export async function sha256(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function patchFingerprint(source, ignoreLayout) {
  return sha256(new TextEncoder().encode(canonicalPatch(source, ignoreLayout)));
}

export function matchesCompiledPatch(project, source) {
  return canonicalPatch(project.files.get(project.entry), true) === canonicalPatch(source, true);
}

export async function compiledWorkflowDescriptor(project, { nativePatch } = {}) {
  const descriptor = { format: 'pd-workflow-project/v1', entry: project.entry, files: [...project.files.keys()] };
  if (nativePatch) return { ...descriptor, runtimeSource: 'pd', nativePatch };
  const source = project.files.get(project.entry);
  const [fingerprint, layoutFingerprint] = await Promise.all([patchFingerprint(source), patchFingerprint(source, true)]);
  return {
    ...descriptor,
    inputs: project.inputs, runtime: project.runtimeSpec, checks: project.checks, hostRequests: project.hostRequests,
    patchFingerprint: fingerprint, layoutFingerprint,
  };
}

export function nativeDescriptorOptions(descriptor, base = '') {
  const options = descriptor.nativePatch ?? {};
  if (!isRecord(options) || Object.keys(options).some((key) => !['inputs', 'assets', 'runtime'].includes(key))) {
    throw new Error('Invalid native workflow options in the project descriptor.');
  }
  const { inputs, assets, runtime } = options;
  return {
    ...(inputs !== undefined && { inputs: fileList(inputs) }),
    ...(assets !== undefined && { assets: fileList(assets).map((path) => base + path) }),
    ...(runtime !== undefined && { runtime }),
  };
}

export function workflowPatchFiles(project, snapshot, base = '') {
  const files = new Map();
  const entryBase = directory(project.entry);
  const outputs = new Set([project, ...project.operations.values()].flatMap((operation) =>
    operation.outputs.map((output) => entryBase + output)));
  for (const [path, contents] of snapshot) {
    if (!path.startsWith(base)) continue;
    const relative = path.slice(base.length);
    if (outputs.has(relative) && !project.files.has(relative)) continue;
    files.set(relative, contents);
  }
  if (!files.has(project.entry)) throw new Error(`Missing open patch ${project.entry}.`);
  return files;
}

function compileProjectRuntime(runtimeSpec, { settingsLocation, operationLocations, caseLocations } = {}) {
  let workflow;
  let requestContracts;
  try {
    workflow = runtimeInterface(runtimeSpec, operationLocations);
    requestContracts = compileHostRequestContracts(runtimeSpec.hostRequests ?? {}, (shape) => shape);
  } catch (error) {
    throw withPdSourceLocation(error, settingsLocation);
  }
  const cases = compileCases(runtimeSpec.cases, workflow, caseLocations);
  return { runtimeSpec, ...workflow, cases, requestContracts };
}

export function parsePdWorkflowContract(source) {
  const contract = JSON.parse(source);
  if (!isRecord(contract) || Object.keys(contract).some((key) => !['inputs', 'runtime'].includes(key))) {
    throw new Error('The patch contract must be a JSON object with optional inputs and runtime fields.');
  }
  return contract;
}

async function collectPdDependencies(files, readFile, includeBoxLibraries = false) {
  // Iteration also visits newly added libraries. The compiler diagnoses dependency cycles.
  for (const [owner, contents] of files) {
    if (!owner.endsWith('.pd')) continue;
    const imports = [...pdImportDeclarations(pdAnnotations(contents, owner)).values()];
    if (includeBoxLibraries) imports.push(...pdBoxLibraries(contents, owner));
    for (const { filename, location } of imports) {
      let file;
      try {
        file = pdImportPath(owner, filename);
      } catch (error) {
        throw withPdSourceLocation(error, location);
      }
      if (!files.has(file)) files.set(file, await readFile(file, location));
    }
  }
}

export async function loadPdWorkflow(path, readFile, {
  inputs = [], assets = [], runtime = {}, loadFiles = true, defaultRuntimeFiles, testCase,
} = {}) {
  const entry = relativeFlowPath(path);
  if (!entry.endsWith('.pd')) throw new Error(`Expected a Pd entry file: ${path}.`);
  if (!isRecord(runtime)) throw new Error('The Pd workflow runtime must be an object.');
  const { read } = workflowFileReader(readFile);
  async function readProjectFile(file, location) {
    try {
      return await read(file);
    } catch (error) {
      throw withPdSourceLocation(new Error(`Could not read Pd workflow file ${file}: ${error.message}`), location);
    }
  }
  const source = await readProjectFile(entry);
  const files = new Map([[entry, source]]);
  await collectPdDependencies(files, readProjectFile);
  const { resolveShape } = compilePdLibrary(entry, (file) => files.get(file), pdImportPath, { withFunctions: false });
  const embedded = pdWorkflowInfo(source, entry, resolveShape);
  const assetLocations = new Map();
  const base = directory(entry);
  for (const input of embedded?.inputs ?? []) {
    const location = embedded.assetLocations.get(input);
    try {
      assetLocations.set(base + relativeFlowPath(input), location);
    } catch (error) {
      throw withPdSourceLocation(error, location);
    }
  }
  inputs = [...new Set([...(embedded?.inputs ?? []), ...fileList(inputs)])];
  const dependencies = new Set([...inputs.map((input) => base + input), ...fileList(assets)]);
  if (dependencies.has(entry)) {
    throw withPdSourceLocation(new Error(`Workflow input conflicts with the Pd entry file: ${entry}.`), assetLocations.get(entry));
  }
  let runtimeSpec = { ...embedded?.runtime, ...runtime };
  if (runtimeSpec.runtimeFiles === undefined && defaultRuntimeFiles?.length) runtimeSpec.runtimeFiles = defaultRuntimeFiles;
  if (testCase) runtimeSpec = nativeTestRuntime(runtimeSpec, testCase.expect, testCase.name);
  const settingsLocation = embedded?.settingsLocations.length === 1 && !Object.keys(runtime).length ? embedded.settingsLocations[0] : undefined;
  const operationLocations = Object.hasOwn(runtime, 'operations') ? undefined : embedded?.operationLocations;
  const caseLocations = Object.hasOwn(runtime, 'cases') ? undefined : embedded?.caseLocations;
  const project = compileProjectRuntime(runtimeSpec, { settingsLocation, operationLocations, caseLocations });
  if (loadFiles) {
    for (const file of dependencies) {
      if (!files.has(file)) files.set(file, await readProjectFile(file, assetLocations.get(file)));
    }
    await collectPdDependencies(files, readProjectFile, true);
  }
  const hostRequests = [...project.requestContracts].map(([name, { schema }]) => ({ name, sites: [], ...schema }));
  return { ...project, entry, inputs, files: loadFiles ? files : new Map(), hostRequests, checks: [] };
}

export function nativeTestRuntime(runtime, expect, label) {
  if (!isRecord(expect) || !Object.keys(expect).length) throw new Error('Enter a JSON object with at least one expected result.');
  const cases = runtime.cases === undefined ? [] : runtime.cases;
  if (!Array.isArray(cases)) throw new Error('Workflow cases must be an array.');
  const names = new Set(cases.map((testCase) => testCase?.name));
  let name = label;
  for (let suffix = 2; names.has(name); suffix++) name = `${label} ${suffix}`;
  const outputs = new Set([
    ...(isRecord(runtime.outputs) ? Object.keys(runtime.outputs) : fileList(runtime.outputs)),
    ...fileList(runtime.binaryOutputs),
  ]);
  const returns = runtime.returns === undefined ? Object.keys(expect).filter((key) => !outputs.has(key)) : runtime.returns;
  return { ...runtime, returns, cases: [...cases, { name, expect }] };
}

async function loadNativeDescriptor(entry, paths, base, descriptor, readFile, loadFiles) {
  const nativePatch = nativeDescriptorOptions(descriptor);
  const read = (file) => readFile(base + file);
  const project = await loadPdWorkflow(entry, read, { ...nativePatch, loadFiles });
  if (loadFiles) {
    for (const file of paths) {
      if (project.files.has(file)) continue;
      try {
        const contents = await read(file);
        if (contents !== undefined) project.files.set(file, workflowFileContents(contents, file));
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error(`Could not read native project file ${file}: ${error.message}`);
      }
    }
  }
  return { ...project, nativePatch };
}

export async function loadCompiledWorkflowProject(path, readFile, { loadFiles = true } = {}) {
  const { read, readText } = workflowFileReader(readFile);
  const descriptor = JSON.parse(await readText(relativeFlowPath(path)));
  if (descriptor?.format !== 'pd-workflow-project/v1' || !Array.isArray(descriptor.files)) {
    throw new Error(`Invalid compiled workflow descriptor: ${path}.`);
  }
  const entry = relativeFlowPath(descriptor.entry);
  const paths = fileList(descriptor.files);
  if (!entry.endsWith('.pd') || !paths.includes(entry)) throw new Error(`Compiled workflow ${path} has no Pd entry file.`);
  const base = directory(path);
  if (descriptor.runtimeSource === 'pd') return loadNativeDescriptor(entry, paths, base, descriptor, readFile, loadFiles);
  if (!isRecord(descriptor.runtime) || !Array.isArray(descriptor.checks) || !Array.isArray(descriptor.hostRequests)) {
    throw new Error(`Invalid compiled workflow descriptor: ${path}.`);
  }
  const project = compileProjectRuntime(descriptor.runtime);
  const files = new Map();
  if (loadFiles) {
    for (const file of paths) {
      try {
        files.set(file, await read(base + file));
      } catch (error) {
        throw new Error(`Could not read compiled workflow file ${file}: ${error.message}`);
      }
    }
  }
  const ignoreLayout = descriptor.layoutFingerprint !== undefined;
  const fingerprint = ignoreLayout ? descriptor.layoutFingerprint : descriptor.patchFingerprint;
  const verifiedPatch = loadFiles && fingerprint !== undefined ?
    fingerprint === await patchFingerprint(files.get(entry), ignoreLayout) : undefined;
  return {
    ...project, entry, files, inputs: fileList(descriptor.inputs), checks: verifiedPatch === false ? [] : descriptor.checks,
    hostRequests: verifiedPatch === false ? descriptor.hostRequests.map((request) => ({ ...request, sites: [] })) :
      descriptor.hostRequests,
    verifiedPatch,
  };
}

export async function loadWorkflowProject(path, readFile, entry = 'main.pd') {
  if (/\.zip$/i.test(path)) return loadWorkflowArchive(await readFile(relativeFlowPath(path)));
  if (path.endsWith('.pd-project.json')) return loadCompiledWorkflowProject(path, readFile);
  const { read, readText } = workflowFileReader(readFile);
  const project = await loadFlow(path, readText, entry);
  for (const input of project.inputs) {
    const destination = directory(entry) + input;
    if (project.files.has(destination)) throw new Error(`Workflow input conflicts with a generated file: ${input}`);
    try {
      project.files.set(destination, await read(directory(path) + input));
    } catch (error) {
      throw new Error(`Could not read workflow input ${input}: ${error.message}`);
    }
  }
  return project;
}

export async function loadWorkflowArchive(contents) {
  const blob = contents instanceof Blob ? contents : new Blob([workflowFileContents(contents, 'workflow ZIP')]);
  const archive = await readProjectZip(blob);
  const [descriptor] = workflowDescriptorPaths(archive);
  const read = (path) => archive.get(path);
  if (descriptor) return loadCompiledWorkflowProject(descriptor, read);
  const native = nativeWorkflowEntry(archive);
  if (native) {
    const { readText } = workflowFileReader(read);
    const options = parsePdWorkflowContract(await readText(native.contract));
    const project = await loadPdWorkflow(native.entry, read, options);
    return { ...project, files: archive };
  }
  const manifests = [...archive.keys()].filter((path) => path.endsWith('.pd-flow.json')).sort();
  if (!manifests.length) {
    const embedded = embeddedWorkflowEntries(archive);
    if (embedded.length === 1) {
      const project = await loadPdWorkflow(embedded[0], read);
      return { ...project, files: archive };
    }
    if (embedded.length > 1) throw new Error('The workflow ZIP contains more than one .pd patch with @workflow settings.');
    throw new Error('The workflow ZIP needs a .pd-project.json descriptor, a .pd patch with @workflow settings or its .pd-contract.json file, or a .pd-flow.json manifest.');
  }
  if (manifests.length > 1) {
    throw new Error(`The workflow ZIP contains multiple .pd-flow.json manifests: ${manifests.join(', ')}.`);
  }
  const [manifest] = manifests;
  return loadWorkflowProject(manifest, read, manifest.replace(/\.pd-flow\.json$/, '.pd'));
}

export function describeWorkflow(project) {
  const { contract, operations, hostRequests, sampleRate, audioChannels } = project;
  return structuredClone({
    format: 'pd-flow-interface/v1',
    description: contract.description,
    ...(sampleRate === undefined ? {} : { sampleRate }),
    ...(audioChannels === undefined ? {} : { audioChannels }),
    default: !operations.size || hasDefaultOperation(project) ? contract : undefined,
    operations: Object.fromEntries([...operations].map(([name, operation]) => [name, operation.contract])),
    ...(hostRequests?.length ? { hostRequests } : {}),
  });
}

async function openProject(project, { print, sampleRate, loadbang = true }) {
  const { entry, files, checks } = project;
  const { createPd } = await import('./pd-engine.mjs');
  const diagnostics = {};
  const pd = await createPd({
    sampleRate: project.sampleRate ?? sampleRate,
    inputChannels: project.audioChannels?.inputs,
    outputChannels: project.audioChannels?.outputs,
    connectionFailed(connection, source) {
      captureWorkflowConnection(diagnostics, connection, source);
    },
    print(message, level, display, object, source, sourceLocation) {
      captureWorkflowDiagnostic(diagnostics, message, level, display, object, source, sourceLocation);
      print?.(message, level, display);
    },
  });
  try {
    const root = pd.open(entry, files, checks, { loadbang });
    if (diagnostics.error !== undefined) {
      const error = workflowError(pd, checks, diagnostics.error, 'opening');
      const { source } = diagnostics.error;
      if (source && !error.sourceLocation) {
        const location = pdStatementSource(files, source);
        if (location) {
          error.sourceLocation = location;
          error.message += ` ${location.file}:${location.line}:${location.column}`;
        }
      }
      throw error;
    }
    return { pd, root, diagnostics };
  } catch (error) {
    pd.close();
    throw error;
  }
}

function checkWorkflowBindings(pd, project) {
  const operations = [...project.operations];
  if (hasDefaultOperation(project)) operations.unshift([null, project]);
  const missingBindings = [];
  for (const [operation, { runtimeInputs, trigger }] of operations) {
    for (const { name: input, receiver } of runtimeInputs) {
      if (!pd.hasReceiver(receiver)) missingBindings.push({ operation, input, receiver });
    }
    if (trigger && !pd.hasReceiver(trigger)) missingBindings.push({ operation, receiver: trigger });
  }
  if (missingBindings.length) {
    const details = missingBindings.map(({ operation, input, receiver }) => {
      const context = operation === null ? 'default call' : `operation ${operation}`;
      const source = input === undefined ? 'trigger' : `input ${input}`;
      return `${context} ${source} → ${JSON.stringify(receiver)}`;
    });
    throw Object.assign(new Error(`Missing Pd receivers after loadbang: ${details.join(', ')}.`), { missingBindings });
  }
}

export async function inspectWorkflow(project, { print, sampleRate, checkBindings = false } = {}) {
  const { pd, root } = await openProject(project, { print, sampleRate, loadbang: checkBindings });
  try {
    if (checkBindings) checkWorkflowBindings(pd, project);
    const checks = new Map((project.checks ?? []).map((check) => [check.path.join('/'), check]));
    const report = [];
    function visit(canvas, canvasPath, parentPath) {
      const check = checks.get(canvasPath.join('/'));
      const path = check ? [...check.names] : parentPath;
      const byIndex = new Map(canvas.nodes.map(({ id: index, objectId, name, text, inlets, outlets }) => {
        const ports = check?.portNames?.[index] ?? pd.dataPortNames(objectId);
        const shapes = check?.portShapes?.[index];
        return [index, {
          id: check?.ids[index] ?? index, name, text, inlets, outlets,
          ...(ports?.inlets ? { inletNames: [...ports.inlets] } : {}),
          ...(ports?.outlets ? { outletNames: [...ports.outlets] } : {}),
          ...(shapes?.inlets ? { inletShapes: structuredClone(shapes.inlets) } : {}),
          ...(shapes?.outlets ? { outletShapes: structuredClone(shapes.outlets) } : {}),
        }];
      }));
      const nodeId = (index) => byIndex.get(index)?.id ?? index;
      report.push({
        path, nodes: [...byIndex.values()],
        links: canvas.cords.map(({ from, outlet, to, inlet }) => [nodeId(from), nodeId(to), outlet, inlet]),
        namedLinks: canvas.cords.map(({ from, outlet, to, inlet }) => [
          nodeId(from), nodeId(to), byIndex.get(from)?.outletNames?.[outlet] ?? outlet,
          byIndex.get(to)?.inletNames?.[inlet] ?? inlet,
        ]),
      });
      for (const { id, subpatch } of canvas.nodes) {
        if (!subpatch) continue;
        const childPath = [...canvasPath, id];
        visit(pd.snapshot(childPath), childPath, [...path, nodeId(id)]);
      }
    }
    visit(root, [], []);
    return report;
  } finally {
    pd.close();
  }
}

function hostRequestHandler(request, requestTimeout, signal) {
  if (request !== undefined && typeof request !== 'function') throw new Error('The request handler must be a function.');
  if (requestTimeout !== undefined && (!Number.isInteger(requestTimeout) || requestTimeout < 1 || requestTimeout > 2147483647)) {
    throw new Error('Request timeout must be a positive integer number of milliseconds up to 2147483647.');
  }
  if (!request || (requestTimeout === undefined && !signal)) return request;
  return async (event) => {
    const timeout = requestTimeout === undefined ? undefined : new AbortController();
    const requestSignal = signal && timeout ? AbortSignal.any([signal, timeout.signal]) : signal ?? timeout.signal;
    requestSignal.throwIfAborted();
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(requestSignal.reason);
      requestSignal.addEventListener('abort', onAbort, { once: true });
    });
    const timer = timeout && setTimeout(() => timeout.abort(
      new Error(`Host request ${event.name} timed out after ${requestTimeout} ms.`),
    ), requestTimeout);
    try {
      const reply = Promise.resolve().then(() => {
        requestSignal.throwIfAborted();
        return request({ ...event, signal: requestSignal });
      });
      return await Promise.race([reply, cancelled]);
    } finally {
      clearTimeout(timer);
      requestSignal.removeEventListener('abort', onAbort);
    }
  };
}

export async function openWorkflow(project, {
  print, sampleRate, trace, onEvent, onObservation, request, requestTimeout, requestConcurrency,
} = {}) {
  if (onEvent !== undefined && typeof onEvent !== 'function') throw new Error('The event handler must be a function.');
  const handleRequest = hostRequestHandler(request, requestTimeout);
  const { pd, diagnostics } = await openProject(project, { print, sampleRate });

  let running = false, sequencing = false, closed = false;
  function requireIdle() {
    if (closed) throw new Error('This workflow is closed.');
    if (running || sequencing) throw new Error('This workflow is already running.');
  }

  function run(values, { operation, captureFiles = false, captureAudio = false, files, pdMessages = [] }, asynchronous, observationContext) {
    running = true;
    diagnostics.error = undefined;
    let restoreFiles, pending = false, commitOutputs = false;
    function finish() {
      try {
        restoreFiles?.(commitOutputs);
      } finally {
        running = false;
      }
    }
    function failed(error) {
      if (diagnostics.error !== undefined) {
        throw workflowError(pd, project.checks, diagnostics.error, 'running', error);
      }
      throw error;
    }
    try {
      const {
        outputs, outputShapes, binaryOutputs, freshOutputs, runtimeInputs, runtimeFiles, runtimeFileContracts,
        returns, returnShapes, ticks, trigger,
      } = workflowOperation(project, operation);
      const messages = workflowInputMessages(runtimeInputs, values);
      if (!Array.isArray(pdMessages)) throw new Error('pdMessages must be an array of Pd messages.');
      for (const [index, message] of pdMessages.entries()) {
        if (!isRecord(message) || !isPdReceiverName(message.receiver)) {
          throw new Error(`Pd message ${index + 1} needs a receiver name.`);
        }
        const { receiver, ...payload } = message;
        if (Object.hasOwn(payload, 'data') && Object.keys(payload).length === 1) {
          messages.push({ receiver, json: encodeJSON(payload.data, `Pd message ${index + 1}`) });
        } else {
          messages.push({ receiver, ...validatePdMessage(payload, `$/${index}`) });
        }
      }
      let attachments;
      if (files !== undefined) {
        if (!(files instanceof Map)) throw new Error('Workflow files must be a Map keyed by input path.');
        attachments = new Map();
        for (const [path, contents] of files) {
          if (!runtimeFiles.includes(path)) throw new Error(`Undeclared workflow file input: ${path}.`);
          attachments.set(path, workflowFileContents(contents, path));
        }
      }
      if (runtimeFileContracts.size) pd.validateWorkflowFiles(runtimeFileContracts, attachments);
      if (attachments?.size || freshOutputs) restoreFiles = pd.stageWorkflowFiles(attachments, freshOutputs ? outputs : []);
      function collect(outcome) {
        if (diagnostics.error !== undefined) throw new Error(diagnostics.error.message);
        const returned = captureAudio ? outcome.result : outcome;
        validateWorkflowValues(returnShapes, returned);
        const files = captureFiles ? new Map() : undefined;
        const result = { ...pd.readWorkflowOutputs(outputs, { files, binaryOutputs }), ...returned };
        validateWorkflowValues(outputShapes, result);
        commitOutputs = true;
        if (!files && !captureAudio) return result;
        return { result, ...(files ? { files } : {}), ...(captureAudio ? { audio: outcome.audio } : {}) };
      }
      if (asynchronous) {
        const observe = (callback) => observationContext && callback ?
          (event) => callback({ ...observationContext, ...event }) : callback;
        const outcome = pd.runWorkflowAsync(messages, trigger, {
          returns, ticks, captureAudio, trace: observe(trace), onEvent: observe(onEvent), onObservation,
          request: handleRequest, requestConcurrency, requestContracts: project.requestContracts,
        });
        pending = true;
        return outcome.then(collect).catch(failed).finally(finish);
      }
      return collect(pd.runWorkflow(messages, trigger, { returns, ticks, captureAudio, trace, onEvent, onObservation }));
    } catch (error) {
      failed(error);
    } finally {
      if (!pending) finish();
    }
  }

  return {
    run(values, options = {}) {
      requireIdle();
      return run(values, options, false);
    },
    async runAsync(values, options = {}) {
      requireIdle();
      return run(values, options, true);
    },
    async runSteps(steps, { captureFiles = false, captureAudio = false, annotateObservations = false } = {}) {
      requireIdle();
      validateWorkflowSteps(steps);
      const calls = steps.map((step) => ({ ...step }));
      const results = [];
      sequencing = true;
      try {
        for (const [index, { operation, input, files }] of calls.entries()) {
          try {
            const context = annotateObservations ? { step: index + 1, ...(operation !== undefined && { operation }) } : undefined;
            results.push(await run(input, { operation, captureFiles, captureAudio, files }, true, context));
          } catch (error) {
            throw workflowStepError(index, operation, error);
          }
        }
        return results;
      } finally {
        sequencing = false;
      }
    },
    close() {
      if (running || sequencing) throw new Error('Cannot close a workflow during a request.');
      if (closed) return;
      pd.close();
      closed = true;
    },
  };
}

function createWorkerClient(readFile, {
  print, trace, onEvent, onCase, request, requestTimeout, signal,
  createWorker = () => new Worker(new URL('./workflow-worker.mjs', import.meta.url), { type: 'module' }),
}) {
  signal?.throwIfAborted();
  if (onEvent !== undefined && typeof onEvent !== 'function') throw new Error('The event handler must be a function.');
  const lifetime = new AbortController();
  const handleRequest = hostRequestHandler(request, requestTimeout, lifetime.signal);
  const worker = createWorker();
  const pending = new Map();
  let requestId = 0, closed = false, stopReason;

  function stop(error) {
    if (closed) return;
    closed = true;
    stopReason = error;
    signal?.removeEventListener('abort', abort);
    lifetime.abort(error);
    worker.terminate();
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }
  function abort() {
    stop(signal.reason);
  }
  signal?.addEventListener('abort', abort, { once: true });

  function command(type, fields) {
    if (closed) return Promise.reject(stopReason);
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ type, id, ...fields });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function answer(id, action) {
    try {
      const result = await action();
      if (!closed) worker.postMessage({ type: 'host-response', id, result });
    } catch (error) {
      if (!closed) worker.postMessage({ type: 'host-response', id, error: String(error?.message ?? error) });
    }
  }

  worker.onmessage = ({ data }) => {
    if (closed) return;
    switch (data.type) {
      case 'read': void answer(data.id, () => readFile(data.path, { signal: lifetime.signal })); break;
      case 'effect': void answer(data.id, () => handleRequest(data.event)); break;
      case 'print': print?.(data.message, data.level, data.display); break;
      case 'trace': trace?.(data.event); break;
      case 'event': onEvent?.(data.event); break;
      case 'case': onCase?.(data.result); break;
      case 'response': {
        const response = pending.get(data.id);
        if (!response) break;
        pending.delete(data.id);
        if (data.error === undefined) response.resolve(data.result);
        else response.reject(Object.assign(new Error(data.error), workflowErrorDetails(data)));
        break;
      }
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    stop(new Error(event.message || 'The Pd workflow worker stopped.'));
  };
  worker.onmessageerror = () => stop(new Error('Could not read a response from the Pd workflow worker.'));

  return {
    request: command,
    close() { stop(new Error('This workflow is closed.')); },
  };
}

export async function openWorkflowWorker(path, readFile, {
  entry = 'main.pd', patch, patchFiles, sampleRate, requestConcurrency, observe, ...options
} = {}) {
  const client = createWorkerClient(readFile, options);
  let description;
  try {
    description = await client.request('open', {
      path, entry, patch, patchFiles, sampleRate, requestConcurrency, observe,
      trace: Boolean(options.trace), events: Boolean(options.onEvent),
      effects: Boolean(options.request),
    });
  } catch (error) {
    client.close();
    throw error;
  }
  return {
    describe() { return structuredClone(description); },
    run(values, options) { return client.request('run', { values, options }); },
    runSteps(steps, options) { return client.request('run-steps', { steps, options }); },
    close: client.close,
  };
}

async function runWorkerCommand(type, path, readFile, {
  entry = 'main.pd', patch, sampleRate, print, signal, patchFiles, checkBindings, createWorker, onCase,
} = {}) {
  const client = createWorkerClient(readFile, { print, signal, createWorker, onCase });
  try {
    return await client.request(type, { path, entry, patch, sampleRate, patchFiles, checkBindings, reportCases: Boolean(onCase) });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    client.close();
  }
}

export function testWorkflowWorker(path, readFile, options) {
  return runWorkerCommand('test', path, readFile, options);
}

export function inspectWorkflowWorker(path, readFile, options) {
  return runWorkerCommand('inspect', path, readFile, options);
}
