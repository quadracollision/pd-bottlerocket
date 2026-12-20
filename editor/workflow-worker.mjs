import { dataLibraryEnabled } from './pd-edition.mjs';
import {
  describeWorkflow, inspectWorkflow, loadPdWorkflow, loadWorkflowProject, matchesCompiledPatch, openWorkflow, workflowPatchFiles,
} from './workflow-runtime.mjs';
import { testWorkflow } from './workflow-tests.mjs';
import { workflowErrorDetails } from './workflow-errors.mjs';

const pendingHostCalls = new Map();
let hostCallId = 0;
let queue = Promise.resolve();
let workflow;
const print = (message, level, display) => self.postMessage({ type: 'print', message, level, display });

function callHost(type, fields) {
  const id = ++hostCallId;
  return new Promise((resolve, reject) => {
    self.postMessage({ type, id, ...fields });
    pendingHostCalls.set(id, { resolve, reject });
  });
}

async function execute(data) {
  const { type, id } = data;
  try {
    let result;
    if (type === 'inspect' && !dataLibraryEnabled && data.patchFiles) {
      result = await inspectWorkflow({ entry: data.path, files: data.patchFiles }, { sampleRate: data.sampleRate, print });
    } else if (type === 'open' || type === 'test' || type === 'inspect') {
      const { patchFiles } = data;
      const readFile = patchFiles ?
        (path) => {
          if (!patchFiles.has(path)) throw new Error(`Missing project file ${path}.`);
          return patchFiles.get(path);
        } : (path) => callHost('read', { path });
      const project = data.path.endsWith('.pd') ? await loadPdWorkflow(data.path, readFile, data.patch) :
        await loadWorkflowProject(data.path, readFile, data.entry);
      if (patchFiles) {
        const compiled = data.path.endsWith('.pd-project.json');
        const base = compiled ? data.path.slice(0, data.path.lastIndexOf('/') + 1) : '';
        const live = workflowPatchFiles(project, patchFiles, base);
        const matches = compiled ? project.verifiedPatch : matchesCompiledPatch(project, live.get(project.entry));
        if (!matches) project.checks = [];
        project.files = live;
      }
      if (type === 'inspect') {
        result = await inspectWorkflow(project, { sampleRate: data.sampleRate, checkBindings: data.checkBindings, print });
      } else if (type === 'test') {
        const onCase = data.reportCases ? (result) => self.postMessage({ type: 'case', result }) : undefined;
        result = await testWorkflow(project, { sampleRate: data.sampleRate, print, onCase });
      } else {
        workflow = await openWorkflow(project, {
          sampleRate: data.sampleRate,
          requestConcurrency: data.requestConcurrency,
          request: data.effects ? (event) => callHost('effect', { event }) : undefined,
          trace: data.trace ? (event) => self.postMessage({ type: 'trace', event }) : undefined,
          onEvent: data.events ? (event) => self.postMessage({ type: 'event', event }) : undefined,
          onObservation: data.observe ? (label, json) => print(`${label} ${json}\n`, 2) : undefined,
          print,
        });
        result = describeWorkflow(project);
      }
    } else if (type === 'run' && workflow) {
      result = await workflow.runAsync(data.values, data.options);
    } else if (type === 'run-steps' && workflow) {
      result = await workflow.runSteps(data.steps, data.options);
    } else {
      throw new Error(`Unexpected Pd workflow worker request: ${type}.`);
    }
    const outcomes = type === 'run-steps' ? result : type === 'run' ? [result] : [];
    const { captureFiles, captureAudio } = data.options ?? {};
    const transfer = captureFiles || captureAudio ? outcomes.flatMap(({ files, audio }) => [
      ...(captureFiles ? Array.from(files.values(), (bytes) => bytes.buffer) : []),
      ...(captureAudio ? audio.channels.map((samples) => samples.buffer) : []),
    ]) : [];
    self.postMessage({ type: 'response', id, result }, transfer);
  } catch (error) {
    self.postMessage({
      type: 'response', id, error: String(error?.message ?? error), ...workflowErrorDetails(error),
    });
  }
}

self.onmessage = ({ data }) => {
  const { type, id } = data;
  if (type === 'host-response') {
    const call = pendingHostCalls.get(id);
    if (!call) return;
    pendingHostCalls.delete(id);
    if (data.error === undefined) call.resolve(data.result);
    else call.reject(new Error(data.error));
    return;
  }
  queue = queue.then(() => execute(data));
};
