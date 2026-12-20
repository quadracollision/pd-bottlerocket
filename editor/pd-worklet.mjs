import { createPd } from './pd-engine.mjs';
import {
  compileRuntimeFileContracts, compileWorkflowOutputShapes, compileWorkflowReturns, runtimeInterface, validateWorkflowSteps, validateWorkflowValues,
  workflowCommandOptions, workflowInputMessages, workflowOperation,
} from './flow-inputs.mjs';
import { captureWorkflowConnection, captureWorkflowDiagnostic, workflowError, workflowErrorDetails, workflowStepError } from './workflow-errors.mjs';

class PdProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions: { inputChannels = 2, outputChannels = 2 } = {} } = {}) {
    super();
    this.offset = 0;
    this.peak = Array(outputChannels).fill(0);
    this.meterFrames = 0;
    this.ready = this.init(inputChannels, outputChannels);
    this.ready.catch((error) => this.port.postMessage({ type: 'failure', message: error.message }));
    this.port.onmessage = ({ data }) => this.command(data);
  }

  async init(inputChannels, outputChannels) {
    this.pd = await createPd({
      sampleRate, inputChannels, outputChannels,
      connectionFailed: (connection) => {
        if (this.workflowDiagnostics) captureWorkflowConnection(this.workflowDiagnostics, connection);
      },
      print: (message, level, display, object, source, sourceLocation) => {
        if (this.workflowDiagnostics) captureWorkflowDiagnostic(this.workflowDiagnostics, message, level, display, object, source, sourceLocation);
        this.port.postMessage({ type: 'print', message: display ?? message, level });
      },
      midi: (port, bytes, raw) => this.port.postMessage({ type: 'midi', port, bytes, raw }),
      dialog: (request) => this.port.postMessage({ type: 'dialog', ...request }),
      fileWritten: (path) => this.port.postMessage({ type: 'file-written', path }),
    });
    this.inputChannels = inputChannels;
    this.outputChannels = outputChannels;
    this.size = this.pd.blockSize;
    this.input = new Float32Array(this.size * inputChannels);
    this.output = new Float32Array(this.size * outputChannels);
    this.port.postMessage({ type: 'ready', sampleRate, blockSize: this.size, inputChannels, outputChannels });
  }

  async command({ id, method, args }) {
    try {
      await this.ready;
      let result;
      let transfer;
      switch (method) {
        case 'open':
          result = this.pd.open(...args);
          this.workflowErrorObject = undefined;
          break;
        case 'snapshot': result = this.pd.snapshot(...args); break;
        case 'find': result = this.pd.find(...args); break;
        case 'findLastError': result = this.pd.findLastError(); break;
        case 'findWorkflowError':
          result = this.workflowErrorObject ? this.pd.findObject(this.workflowErrorObject) : undefined;
          break;
        case 'canvasProperties': result = this.pd.canvasProperties(...args); break;
        case 'arrayProperties': result = this.pd.arrayProperties(...args); break;
        case 'nextArrayName': result = this.pd.nextArrayName(...args); break;
        case 'values': result = this.pd.values(...args); break;
        case 'presentation': result = this.pd.presentation(...args); break;
        case 'boxDraft': result = this.pd.boxDraft(...args); break;
        case 'widgetEvent': result = this.pd.widgetEvent(...args); break;
        case 'plotPointer': result = this.pd.plotPointer(...args); break;
        case 'scalarPointer': result = this.pd.scalarPointer(...args); break;
        case 'scalarKey': result = this.pd.scalarKey(...args); break;
        case 'atom': result = this.pd.atom(...args); break;
        case 'edit': result = this.pd.edit(...args); break;
        case 'copy': result = this.pd.copy(...args); break;
        case 'files': result = this.pd.files(); break;
        case 'source': result = this.pd.source(); break;
        case 'snapshotFiles': result = this.pd.snapshotFiles(); break;
        case 'dataResults': result = this.pd.dataResults(); break;
        case 'receivers': result = this.pd.receivers(); break;
        case 'fileEntries': result = this.pd.fileEntries(); break;
        case 'saveAs': result = this.pd.saveAs(...args); break;
        case 'readFile': result = this.pd.readFile(...args); break;
        case 'addProjectFiles': result = this.pd.addProjectFiles(...args); break;
        case 'applyConfig': result = this.pd.applyConfig(...args); break;
        case 'midiInput': result = this.pd.midiInput(...args); break;
        case 'finishDialog': result = this.pd.finishDialog(...args); break;
        case 'click': result = this.pd.click(...args); break;
        case 'float': result = this.pd.float(...args); break;
        case 'send': result = this.pd.send(...args); break;
        case 'sendData': {
          const diagnostics = {};
          this.workflowDiagnostics = diagnostics;
          try {
            this.pd.sendData(...args);
          } finally {
            this.workflowDiagnostics = undefined;
          }
          if (diagnostics.error) throw workflowError(this.pd, [], diagnostics.error, 'sending data to');
          break;
        }
        case 'runWorkflow':
          result = this.runWorkflow(...args);
          transfer = args[2]?.captureAudio ? result.audio.channels.map((samples) => samples.buffer) : undefined;
          break;
        case 'runWorkflowSteps':
          result = this.runWorkflowSteps(...args);
          transfer = args[3]?.captureAudio ? result.flatMap(({ audio }) => audio.channels.map((samples) => samples.buffer)) : undefined;
          break;
        case 'dsp': result = this.pd.dsp(...args); break;
        default: throw new Error(`Unknown Pd command: ${method}`);
      }
      this.port.postMessage({ type: 'response', id, result }, transfer ?? []);
    } catch (error) {
      this.port.postMessage({
        type: 'response', id, error: error.message, ...workflowErrorDetails(error),
      });
    }
  }

  runWorkflowSteps(steps, runtime, observe, { captureAudio = false, captureObservations = false } = {}) {
    const workflow = runtimeInterface(runtime);
    validateWorkflowSteps(steps);
    const { audioChannels } = workflow;
    if (audioChannels && (audioChannels.inputs !== this.inputChannels || audioChannels.outputs !== this.outputChannels)) {
      throw new Error('The workflow audio channel counts do not match this AudioWorklet.');
    }
    return steps.map(({ operation: name, input, files }, index) => {
      try {
        const operation = workflowOperation(workflow, name);
        for (const path of files?.keys() ?? []) {
          if (!operation.runtimeFiles.includes(path)) throw new Error(`Undeclared workflow file input: ${path}.`);
        }
        const messages = workflowInputMessages(operation.runtimeInputs, input);
        const observationContext = { step: index + 1, ...(name !== undefined && { operation: name }) };
        return this.runWorkflow(messages, operation.trigger, {
          ...workflowCommandOptions(operation), files, observe, captureAudio, captureObservations, observationContext,
        });
      } catch (error) {
        throw workflowStepError(index, name, error);
      }
    });
  }

  runWorkflow(messages, trigger, {
    outputs = [], binaryOutputs, freshOutputs, observe = false, files, returnDeclarations = [], outputDeclarations = {},
    runtimeFileDeclarations = {}, captureAudio = false, captureObservations = false, observationContext, ...options
  } = {}) {
    const diagnostics = {};
    this.workflowErrorObject = undefined;
    const { returnShapes } = compileWorkflowReturns(returnDeclarations);
    const outputShapes = compileWorkflowOutputShapes(outputDeclarations);
    const runtimeFileContracts = compileRuntimeFileContracts(runtimeFileDeclarations);
    if (runtimeFileContracts.size) this.pd.validateWorkflowFiles(runtimeFileContracts, files);
    const restoreFiles = files?.size || freshOutputs ?
      this.pd.stageWorkflowFiles(files, freshOutputs ? outputs : []) : undefined;
    this.workflowDiagnostics = diagnostics;
    let commitOutputs = false;
    try {
      const onObservation = observe || captureObservations ? (label, json, event) => {
        if (observe) this.port.postMessage({ type: 'print', message: `${label} ${json}\n`, level: 2 });
        if (captureObservations) this.port.postMessage({
          type: 'workflow-observation', kind: label, event: { ...observationContext, ...event },
        });
      } : undefined;
      const outcome = this.pd.runWorkflow(messages, trigger, { ...options, onObservation, captureAudio });
      if (diagnostics.error) throw new Error(diagnostics.error.message);
      const returned = captureAudio ? outcome.result : outcome;
      validateWorkflowValues(returnShapes, returned);
      const result = { ...this.pd.readWorkflowOutputs(outputs, { binaryOutputs }), ...returned };
      validateWorkflowValues(outputShapes, result);
      commitOutputs = true;
      return captureAudio ? { result, audio: outcome.audio } : result;
    } catch (error) {
      if (diagnostics.error) {
        this.workflowErrorObject = diagnostics.error.object;
        throw workflowError(this.pd, [], diagnostics.error, 'running', error);
      }
      throw error;
    } finally {
      this.workflowDiagnostics = undefined;
      restoreFiles?.(commitOutputs);
    }
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!this.output || !output?.length) return true;
    const input = inputs[0] ?? [];
    const { size, inputChannels, outputChannels } = this;
    const monoInput = inputChannels === 2 && input.length === 1 ? input[0] : undefined;
    const frames = output[0].length;
    for (let frame = 0; frame < frames; frame++) {
      const offset = this.offset;
      for (let channel = 0; channel < inputChannels; channel++) {
        this.input[channel * size + offset] = (input[channel] ?? monoInput)?.[frame] ?? 0;
      }
      for (let channel = 0; channel < outputChannels; channel++) {
        const index = channel * size + offset;
        const value = this.output[index];
        if (output[channel]) output[channel][frame] = value;
        this.peak[channel] = Math.max(this.peak[channel], Math.abs(value));
      }
      if (++this.offset === size) {
        this.pd.process(this.input, this.output);
        this.offset = 0;
      }
    }
    this.meterFrames += frames;
    if (this.meterFrames >= sampleRate / 20) {
      this.port.postMessage({ type: 'meter', peak: this.peak });
      this.peak.fill(0);
      this.meterFrames = 0;
    }
    return true;
  }
}

registerProcessor('pure-data', PdProcessor);
