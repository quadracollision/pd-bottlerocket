import { workflowErrorDetails } from './workflow-errors.mjs';

const modules = new WeakMap();

export class PdAudio extends EventTarget {
  constructor(context, { inputChannels = 2, outputChannels = 2 } = {}) {
    super();
    if (!Number.isSafeInteger(inputChannels) || inputChannels < 0 ||
        !Number.isSafeInteger(outputChannels) || outputChannels < 1) {
      throw new Error('PdAudio requires a nonnegative input channel count and a positive output channel count.');
    }
    this.context = context;
    this.channels = { inputChannels, outputChannels };
    this.pending = new Map();
    this.requestId = 0;
    this.ready = this.init();
  }

  async init() {
    if (!this.context.audioWorklet) throw new Error('Pd audio needs AudioWorklet on HTTPS or localhost.');
    let module = modules.get(this.context);
    if (!module) {
      const url = new URL('./pd-worklet.mjs', import.meta.url);
      module = this.context.audioWorklet.addModule(url).catch((error) => {
        modules.delete(this.context);
        throw new Error(`Could not load the Pd audio engine. Run npm run build first. ${error.message}`);
      });
      modules.set(this.context, module);
    }
    await module;
    const { inputChannels, outputChannels } = this.channels;
    this.node = new AudioWorkletNode(this.context, 'pure-data', {
      numberOfInputs: inputChannels ? 1 : 0, numberOfOutputs: 1, outputChannelCount: [outputChannels],
      channelCount: Math.max(1, inputChannels), channelCountMode: 'explicit',
      channelInterpretation: inputChannels === 2 ? 'speakers' : 'discrete',
      processorOptions: this.channels,
    });
    return new Promise((resolve, reject) => {
      this.node.onprocessorerror = () => {
        const error = new Error('The Pd audio processor stopped.');
        reject(error);
        for (const request of this.pending.values()) request.reject(error);
        this.pending.clear();
        this.failure = error;
        this.dispatchEvent(new CustomEvent('failure', { detail: error.message }));
      };
      this.node.port.onmessage = ({ data }) => {
        switch (data.type) {
          case 'ready': resolve(data); break;
          case 'failure': reject(new Error(data.message)); break;
          case 'response': {
            const request = this.pending.get(data.id);
            if (!request) break;
            this.pending.delete(data.id);
            if (data.error !== undefined) request.reject(Object.assign(new Error(data.error), workflowErrorDetails(data)));
            else request.resolve(data.result);
            break;
          }
          default: this.dispatchEvent(new CustomEvent(data.type, { detail: data }));
        }
      };
    });
  }

  async command(method, ...args) {
    await this.ready;
    if (this.failure) throw this.failure;
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.node.port.postMessage({ id, method, args });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}
