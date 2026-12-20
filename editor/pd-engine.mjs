import createPdModule from './engine/pd.mjs';
import { createDataDecoder, jsonFileFormat, readDataFile } from './data-files.mjs';
import { encodeJSON } from './flow-inputs.mjs';
import { installPdData } from './pd-edition.mjs';
import { isPdReceiverName } from './pd-message.mjs';
import { putItems } from './pd-put.mjs';
import { drawingScene } from './scalar-scene.mjs';

function pathSegments(path) {
  const segments = path.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\\\0]/.test(part))) {
    throw new Error(`Invalid project path: ${path}`);
  }
  return segments;
}

function removeTree(fs, directory) {
  for (const name of fs.readdir(directory)) {
    if (name === '.' || name === '..') continue;
    const file = `${directory}/${name}`;
    if (fs.isDir(fs.stat(file).mode)) removeTree(fs, file);
    else fs.unlink(file);
  }
  fs.rmdir(directory);
}

function listTree(fs, base, prefix = '', folders) {
  const files = [];
  for (const name of fs.readdir(base + prefix)) {
    if (name === '.' || name === '..') continue;
    const relative = `${prefix}/${name}`;
    if (fs.isDir(fs.stat(base + relative).mode)) {
      folders?.push(relative.slice(1));
      files.push(...listTree(fs, base, relative, folders));
    }
    else files.push(relative.slice(1));
  }
  return files.sort();
}

function arrayFormat({ name, length, style, saveContents }) {
  if (typeof name !== 'string' || !name.length || name.includes('\0')) {
    throw new Error('Enter an array name.');
  }
  if (!Number.isInteger(length) || length < 1 || length > 536870911 || Math.fround(length) !== length) {
    throw new Error('Enter a positive whole Pd array size.');
  }
  if (![0, 1, 2].includes(style)) throw new Error('Select an array drawing style.');
  const flags = Number(Boolean(saveContents)) + 2 * (style === 2 ? 2 : 1 - style);
  return { escapedName: name.startsWith('-') ? '-' + name : name, length, flags };
}

function checkBoxPosition(x, y) {
  if (![x, y].every((value) => Number.isInteger(value) && value >= -32768 && value <= 32767)) {
    throw new Error('Box position exceeds Pd’s canvas bounds.');
  }
}

export async function createPd({
  sampleRate = 48000, inputChannels = 2, outputChannels = 2, print, midi, dialog, fileWritten, connectionFailed,
} = {}) {
  const dialogs = new Map();
  let dialogId = 0;
  const module = await createPdModule({
    onPdPrint: print,
    onPdConnectionFailed: connectionFailed,
    onPdMidi: midi,
    onPdDialog(receiver, path, mode) {
      if (!dialog) return;
      const id = ++dialogId;
      dialogs.set(id, { receiver, mode });
      dialog({ id, path, mode });
    },
  });
  const { FS: fs } = module;
  const decodeData = createDataDecoder(module);
  const call = (name, result, ...types) => module.cwrap(name, result, types);
  const describe = module._pd_browser_describe;
  const saveAs = call('pd_browser_save_as', 'number', 'number', 'string', 'string');
  const openFile = call('libpd_openfile', 'number', 'string', 'string');
  const openWithoutLoadbang = call('pd_browser_open_without_loadbang', 'number', 'string', 'string');
  const receiverExists = call('libpd_exists', 'number', 'string');
  const addSymbol = call('libpd_add_symbol', null, 'string');
  const finishMessage = call('libpd_finish_message', 'number', 'string', 'string');
  const finishList = call('libpd_finish_list', 'number', 'string');
  const sendFloat = call('libpd_float', 'number', 'string', 'number');
  const sendSymbol = call('libpd_symbol', 'number', 'string', 'string');
  const sendBang = call('libpd_bang', 'number', 'string');
  const create = call('pd_browser_create', 'number', 'number', 'string', 'number', 'number', 'string');
  const draftBox = call('pd_browser_box_draft', 'number', 'number', 'number', 'number', 'number', 'number',
    'number', 'string', 'number');
  const draftControl = call('pd_browser_control_draft', 'number', 'number', 'string');
  const nextArrayName = call('pd_browser_next_array_name', 'string');
  const createArray = call('pd_browser_create_array', null, 'number', 'string', 'number', 'number', 'number', 'number', 'number');
  const editText = call('pd_browser_edit_text', 'number', 'number', 'number', 'string');
  const historyLabel = call('pd_browser_history_label', 'string', 'number', 'number');
  const editClipboard = call('pd_browser_clipboard', 'number', 'number', 'string', 'number', 'number');
  const selectionCommand = call('pd_browser_selection_command', 'number', 'number', 'string',
    'number', 'number', 'number', 'number', 'number', 'number');
  const findBoxes = call('pd_browser_find', 'number', 'number', 'string', 'number', 'number');
  const atomInput = call('pd_browser_atom_input', 'number', 'number', 'number', 'string');
  const editArray = call('pd_browser_array_edit', 'number', 'number', 'number', 'string', 'number', 'number', 'number');
  module._pd_browser_install_hooks();
  module._libpd_init();
  installPdData(module);
  module._pd_browser_load_vanilla();
  module._libpd_init_audio(inputChannels, outputChannels, sampleRate);

  const blockSize = module._libpd_blocksize();
  const inputLength = inputChannels * blockSize;
  const outputLength = outputChannels * blockSize;
  const inputPtr = module._malloc(inputLength * Float32Array.BYTES_PER_ELEMENT);
  const outputPtr = module._malloc(outputLength * Float32Array.BYTES_PER_ELEMENT);
  let revision = 0;
  let project;
  let openingReturns, workflowReturns;
  let workflowRunning = false;
  module.onPdReturn = (name, value) => {
    if (workflowReturns) {
      if (workflowReturns.has(name)) workflowReturns.set(name, value);
      return;
    }
    (openingReturns ?? project?.returns)?.set(name, value);
  };
  let scalarDrag, scalarFocus;
  if (fileWritten) module.onPdFileWritten = (path) => {
    if (!workflowRunning && project && path.startsWith(project.directory + '/')) {
      fileWritten(path.slice(project.directory.length + 1));
    }
  };

  function close() {
    if (workflowRunning) throw new Error('Cannot close Pd while a workflow is running.');
    if (!project) return;
    scalarDrag = scalarFocus = undefined;
    module._libpd_closefile(project.canvas);
    removeTree(fs, project.directory);
    project = undefined;
  }

  function getCanvas(path, active = project) {
    if (!active) throw new Error('Open a Pd patch first.');
    let canvas = active.canvas;
    for (const index of path) {
      if (!Number.isInteger(index) || index < 0) throw new Error('Invalid canvas path.');
      canvas = module._pd_browser_subcanvas(canvas, index);
      if (!canvas) throw new Error('This object does not contain a canvas.');
    }
    return canvas;
  }

  function editableCanvas(path) {
    const canvas = getCanvas(path);
    if (module._pd_browser_canvas_document(canvas) !== project.canvas) {
      throw new Error('Open the abstraction file directly to edit it.');
    }
    return canvas;
  }

  function canvasProperties(canvas) {
    let properties;
    module.onPdCanvasProperties = (value) => { properties = value; };
    try {
      module._pd_browser_canvas_properties(canvas);
    } finally {
      module.onPdCanvasProperties = undefined;
    }
    return properties;
  }

  function applyCanvasProperties(canvas, settings) {
    const current = canvasProperties(canvas);
    const { mode } = settings;
    if (mode === 'canvas') {
      const xUnit = Math.fround(settings.xUnit), yUnit = Math.fround(settings.yUnit);
      for (const [axis, unit, size] of [['X', xUnit, current.windowWidth], ['Y', -yUnit, current.windowHeight]]) {
        const origin = unit < 0 ? Math.fround(-unit * size) : 0;
        const end = Math.fround(origin + unit);
        if (!Number.isFinite(origin) || !Number.isFinite(end) || end === origin) {
          throw new Error(`${axis} units per pixel must be a finite, nonzero Pd scale.`);
        }
      }
      if (current.mode !== mode || xUnit !== current.xUnit || yUnit !== current.yUnit) {
        module._pd_browser_canvas_scale(canvas, xUnit, yUnit);
      }
      return;
    }
    if (!['graph', 'legacy'].includes(mode)) throw new Error('Select a canvas display mode.');
    const [x1, y1, x2, y2] = [settings.x1, settings.y1, settings.x2, settings.y2].map(Math.fround);
    for (const [axis, from, to] of [['X', x1, x2], ['Y', y1, y2]]) {
      const span = Math.fround(to - from);
      if (!Number.isFinite(span) || !span) throw new Error(`${axis} range endpoints must be distinct finite Pd numbers.`);
    }
    const { width, height } = settings;
    const marginX = mode === 'legacy' ? 0 : settings.marginX;
    const marginY = mode === 'legacy' ? 0 : settings.marginY;
    const pdInteger = (value) => Number.isInteger(value) && Math.fround(value) === value &&
      value >= -2147483648 && value < 2147483648;
    if (![width, height].every((value) => pdInteger(value) && value > 0)) {
      throw new Error('Panel width and height must be positive whole Pd pixel values.');
    }
    if (![marginX, marginY].every(pdInteger)) throw new Error('Panel margins must be whole Pd pixel values.');
    module._pd_browser_canvas_graph(canvas, Number(mode === 'legacy'), Number(Boolean(settings.hideLabel)),
      x1, y1, x2, y2, width, height, marginX, marginY);
  }

  function snapshot(path = [], active = project) {
    const canvas = getCanvas(path, active);
    const nodes = [], cords = [];
    const scenes = [nodes];
    const lastNode = () => scenes.at(-1).at(-1);
    module.onPdObject = (pointer, id, x, y, width, type, name, text, inlets, outlets, subpatch, abstraction) => {
      const node = { id, x, y, width, type, name, text, inlets, outlets, subpatch, abstraction };
      if (type >= 0 && scenes.length === 1) node.objectId = pointer;
      if (subpatch) node.canvasId = pointer;
      if (type < 0 && name === 'array') node.arrayId = pointer;
      const config = module.pdDataConfigPath?.(pointer);
      const base = active.directory + '/';
      if (config?.startsWith(base)) node.config = config.slice(base.length);
      scenes.at(-1).push(node);
    };
    module.onPdConnection = (from, outlet, to, inlet, signal, x1, y1, x2, y2) => {
      cords.push({ from, outlet, to, inlet, signal, x1, y1, x2, y2 });
    };
    module.onPdBoxRect = (rect) => { lastNode().rect = rect; };
    module.onPdIemWidget = (label) => { lastNode().iem = label; };
    module.onPdWidget = (id, label, width, height, min, max, vertical, logarithmic) => {
      lastNode().widget = { label, width, height, min, max, vertical, logarithmic };
    };
    module.onPdGraph = (id, width, height, label) => {
      if (id < 0) scenes.pop();
      else {
        const panel = { width, height, label, nodes: [] };
        lastNode().panel = panel;
        scenes.push(panel.nodes);
      }
    };
    module.onPdAtom = (id, kind) => { lastNode().atom = kind; };
    module.onPdDecoration = (id, width, height, label, x, y, size, background, foreground) => {
      lastNode().decoration = { width, height, label, x, y, size, background, foreground };
    };
    try {
      describe(canvas);
    } finally {
      module.onPdObject = module.onPdConnection = module.onPdWidget = undefined;
      module.onPdBoxRect = undefined;
      module.onPdIemWidget = undefined;
      module.onPdGraph = module.onPdAtom = module.onPdDecoration = undefined;
    }
    const { windowX: x, windowY: y, windowWidth: width, windowHeight: height } = canvasProperties(canvas);
    return {
      nodes, cords, geometry: { x, y, width, height }, dollarZero: module._libpd_getdollarzero(canvas),
      undo: historyLabel(canvas, 0), redo: historyLabel(canvas, 1),
      clipboard: module._pd_browser_clipboard_contents(),
      fontSize: module._pd_browser_font_size(canvas), zoom: module._pd_browser_zoom_factor(canvas),
    };
  }

  function withIndices(values, action) {
    const indices = [...new Set(values)].sort((a, b) => a - b);
    if (!indices.every((index) => Number.isInteger(index) && index >= 0 && index <= 2147483647)) {
      throw new Error('Invalid Pd box selection.');
    }
    if (!indices.length) return action(0, 0);
    const memory = module._malloc(indices.length * 4);
    if (!memory) throw new Error('Pd could not store the selection.');
    try {
      new Int32Array(module.HEAPF32.buffer, memory, indices.length).set(indices);
      return action(memory, indices.length);
    } finally {
      module._free(memory);
    }
  }

  function withReportedSelection(indices, action) {
    const selection = [];
    module.onPdSelected = (index) => selection.push(index);
    try {
      withIndices(indices, action);
      return selection;
    } finally {
      module.onPdSelected = undefined;
    }
  }

  function clipboard(canvas, action, indices) {
    return withReportedSelection(indices, (address, count) => editClipboard(canvas, action, address, count));
  }

  function findLocation(action) {
    const indices = [];
    module.onPdFindIndex = (index) => indices.push(index);
    try {
      const count = action();
      const [index, ...ancestors] = indices;
      return { count, match: index === undefined ? undefined : { path: ancestors.reverse(), index } };
    } finally {
      module.onPdFindIndex = undefined;
    }
  }

  function frame(canvas, columns = 0, root, { selected = [], editing = false, staticBoxes = true } = {}) {
    const values = [], plots = [];
    module.onPdValue = (id, value) => values.push([id, value]);
    module.onPdArray = (name, style, color, width, x1, x2, y1, y2, points) => {
      plots.push({ name, style, color, width, x1, x2, y1, y2, points });
    };
    const scene = root && drawingScene();
    const widgets = [], boxes = [];
    let view, axes;
    if (scene) {
      module.onPdScalarView = (x, y, width, height) => { view = { x, y, width, height }; };
      module.onPdDraw = scene.command;
      module.onPdObjectScene = (id, iem, x, y, width, height, advance, lineHeight) => {
        const commands = drawingScene(iem ? undefined : { advance, lineHeight });
        (iem ? widgets : boxes).push({ id, x, y, width, height, commands });
        module.onPdDraw = commands.command;
      };
      module.onPdAxesSize = (width, height) => { axes = { width, height }; };
      module.onPdAxis = (vertical, axis) => {
        axes[vertical ? 'y' : 'x'] = axis;
      };
      module.onPdAxisLabel = (vertical, value, text) => axes[vertical ? 'y' : 'x'].labels.push({ value, text });
    }
    try {
      module._pd_browser_values(canvas);
      if (columns > 0) module._pd_browser_arrays(canvas, columns);
      if (scene) {
        module._pd_browser_scalars(root, canvas);
        module._pd_browser_graph_axes(canvas);
        withIndices(Array.isArray(selected) ? selected : [selected], (address, count) =>
          module._pd_browser_boxes(root, canvas, address, count, Number(editing), Number(staticBoxes)));
      }
    } finally {
      module.onPdValue = module.onPdArray = undefined;
      module.onPdScalarView = module.onPdDraw = undefined;
      module.onPdObjectScene = undefined;
      module.onPdAxis = module.onPdAxisLabel = undefined;
      module.onPdAxesSize = undefined;
    }
    return {
      values, plots, axes, scalars: view && { ...view, shapes: scene.shapes() },
      widgets: widgets.map(({ commands, ...geometry }) => ({ ...geometry, shapes: commands.shapes() })),
      boxes: boxes.map(({ commands, ...geometry }) => ({ ...geometry, shapes: commands.shapes() })),
    };
  }

  function projectSource() {
    let source;
    module.onPdText = (text) => { source = text; };
    try {
      module._pd_browser_source(getCanvas([]));
    } finally {
      module.onPdText = undefined;
    }
    return source;
  }

  function saveProject() {
    const source = projectSource();
    const file = `${project.directory}/${project.entry}`;
    fs.writeFile(file, source);
    return source;
  }

  function open(entry, files, checks = [], { loadbang = true } = {}) {
    if (workflowRunning) throw new Error('Cannot open a patch while a workflow is running.');
    const segments = pathSegments(entry);
    const name = segments.pop();
    const source = files.get(entry);
    const header = typeof source === 'string' ? source :
      source && module.UTF8ArrayToString(source, 0, source.length);
    if (!name.endsWith('.pd') || !header || !/^\s*(?:#N\s+struct[^;]*;\s*)*#N\s+canvas\s/.test(header)) {
      throw new Error('Select a Pd patch with a #N canvas header.');
    }
    const directory = `/project-${++revision}`;
    const patchDirectory = [directory, ...segments].join('/');
    fs.mkdir(directory);
    let canvas, graph;
    const candidate = { directory, entry, returns: new Map() };
    dialogs.clear();
    try {
      for (const [path, contents] of files) {
        const parts = pathSegments(path);
        const fileName = parts.pop();
        const parent = [directory, ...parts].join('/');
        fs.mkdirTree(parent);
        fs.writeFile(`${parent}/${fileName}`, contents);
      }
      openingReturns = candidate.returns;
      try {
        canvas = (loadbang ? openFile : openWithoutLoadbang)(name, patchDirectory);
      } finally {
        openingReturns = undefined;
      }
      if (!canvas) throw new Error(`Pd could not open ${entry}.`);
      candidate.canvas = canvas;
      graph = snapshot([], candidate);
      const cordKey = ({ from, outlet, to, inlet }) => `${from}:${outlet}:${to}:${inlet}`;
      for (const { path, names, ids, cords, portNames } of checks) {
        const actual = path.length ? snapshot(path, candidate) : graph;
        const connected = new Set(actual.cords.map(cordKey));
        for (const cord of cords) {
          if (connected.has(cordKey(cord))) continue;
          const prefix = names.length ? names.join('/') + '/' : '';
          const error = new Error(`Pd rejected the link from ${prefix}${ids[cord.from]} outlet ${cord.outlet} to ${prefix}${ids[cord.to]} inlet ${cord.inlet}.`);
          error.link = {
            path: [...names], from: ids[cord.from], to: ids[cord.to], outlet: cord.outlet, inlet: cord.inlet,
            outletName: portNames?.[cord.from]?.outlets?.[cord.outlet],
            inletName: portNames?.[cord.to]?.inlets?.[cord.inlet],
          };
          throw error;
        }
      }
    } catch (error) {
      if (canvas) module._libpd_closefile(canvas);
      removeTree(fs, directory);
      throw error;
    }
    close();
    project = candidate;
    return graph;
  }

  function send(receiver, selector, atoms = []) {
    if (selector === 'bang' && !atoms.length) return sendBang(receiver) === 0;
    if (selector === 'float' && atoms.length === 1) return sendFloat(receiver, atoms[0]) === 0;
    if (selector === 'symbol' && atoms.length === 1) return sendSymbol(receiver, atoms[0]) === 0;
    if (module._libpd_start_message(atoms.length) !== 0) throw new Error('Pd could not allocate a message.');
    for (const atom of atoms) {
      if (typeof atom === 'number') module._libpd_add_float(atom);
      else addSymbol(atom);
    }
    const result = selector === 'list' ? finishList(receiver) : finishMessage(receiver, selector);
    return result === 0;
  }

  function dispatchWorkflow(messages, trigger) {
    if (!project) throw new Error('Open a Pd patch first.');
    for (const receiver of [...messages.map(({ receiver }) => receiver), ...(trigger ? [trigger] : [])]) {
      if (!receiverExists(receiver)) throw new Error(`No Pd receiver bound to ${receiver}.`);
    }
    let byteCapacity = 0;
    let capacity = 0;
    const payloads = messages.map((message) => {
      if (message.json === undefined) {
        capacity = Math.max(capacity, message.atoms.length);
        return message;
      }
      const length = module.lengthBytesUTF8(message.json);
      byteCapacity = Math.max(byteCapacity, length + 1);
      capacity = Math.max(capacity, length);
      return { ...message, length };
    });
    if ((module._pd_data_atom_size && capacity > Math.floor(2147483647 / module._pd_data_atom_size())) ||
        (capacity && module._libpd_start_message(capacity) !== 0)) {
      throw new Error('Pd could not allocate the workflow inputs.');
    }
    const memory = byteCapacity ? module._malloc(byteCapacity) : 0;
    if (byteCapacity && !memory) throw new Error('Pd could not allocate the workflow payload.');
    try {
      for (let { receiver, json, length, selector, atoms } of payloads) {
        if (json !== undefined) {
          module.stringToUTF8(json, memory, length + 1);
          selector = 'data';
          atoms = new Uint8Array(module.HEAPF32.buffer, memory, length);
        }
        if (!send(receiver, selector, atoms)) throw new Error(`Pd could not deliver the input to ${receiver}.`);
      }
    } finally {
      if (memory) module._free(memory);
    }
    if (trigger && !send(trigger, 'bang')) throw new Error(`No Pd receiver bound to ${trigger}.`);
  }

  function captureWorkflow({ returns = [], ticks = 0, captureAudio = false, trace, onEvent, onObservation }, onRequest) {
    if (workflowRunning) throw new Error('This workflow is already running.');
    if (!Number.isSafeInteger(ticks) || ticks < 0) throw new Error('Workflow ticks must be a nonnegative integer.');
    const values = new Map(returns.map((name) => [name, undefined]));
    const traces = trace ? [] : undefined;
    const segments = captureAudio ? [] : undefined;
    const framesPerAdvance = ticks * blockSize;
    if (captureAudio && !Number.isSafeInteger(framesPerAdvance)) throw new Error('Cannot capture this many Pd audio frames.');
    workflowRunning = true;
    workflowReturns = values;
    module.onPdRequest = onRequest;
    if (onObservation || onEvent) module.onPdEmit = (name, value) => {
      if (onObservation) onObservation('Event', JSON.stringify({ name, value }), { name, value });
      if (onEvent) onEvent({ name, value: structuredClone(value) });
    };
    if (onObservation || traces) module.onPdTrace = (name, value) => {
      if (onObservation) onObservation('Trace', JSON.stringify({ name, value }), { name, value });
      traces?.push({ name, value });
    };
    return {
      advance() {
        const inputStart = inputPtr / Float32Array.BYTES_PER_ELEMENT;
        const outputStart = outputPtr / Float32Array.BYTES_PER_ELEMENT;
        const channels = segments && framesPerAdvance ?
          Array.from({ length: outputChannels }, () => new Float32Array(framesPerAdvance)) : undefined;
        for (let tick = 0; tick < ticks; tick++) {
          module.HEAPF32.fill(0, inputStart, inputStart + inputLength);
          module._libpd_process_raw(inputPtr, outputPtr);
          channels?.forEach((samples, index) => {
            const start = outputStart + index * blockSize;
            samples.set(module.HEAPF32.subarray(start, start + blockSize), tick * blockSize);
          });
        }
        if (channels) segments.push(channels);
      },
      result() {
        for (const [name, value] of values) {
          if (value === undefined) throw new Error(`Workflow did not return ${name}.`);
        }
        const result = Object.fromEntries(values);
        if (!segments) return result;
        const frames = segments.length * framesPerAdvance;
        const channels = segments.length === 1 ? segments[0] : Array.from({ length: outputChannels }, (_, channel) => {
          const samples = new Float32Array(frames);
          segments.forEach((segment, index) => samples.set(segment[channel], index * framesPerAdvance));
          return samples;
        });
        return { result, audio: { sampleRate, frames, channels } };
      },
      finish() {
        module.onPdRequest = undefined;
        workflowReturns = undefined;
        module.onPdTrace = undefined;
        module.onPdEmit = undefined;
        workflowRunning = false;
        if (traces) for (const event of traces) trace(event);
      },
    };
  }

  function runWorkflow(messages, trigger, options = {}) {
    const capture = captureWorkflow(options);
    try {
      dispatchWorkflow(messages, trigger);
      capture.advance();
      return capture.result();
    } finally {
      capture.finish();
    }
  }

  async function runWorkflowAsync(messages, trigger, options = {}) {
    const { request, requestConcurrency = 1, requestContracts } = options;
    if (!Number.isSafeInteger(requestConcurrency) || requestConcurrency < 1) {
      throw new Error('Request concurrency must be a positive integer.');
    }
    if (typeof request !== 'function') return runWorkflow(messages, trigger, options);
    const requests = [];
    const capture = captureWorkflow(options, (name, input, reply) => requests.push({ name, input, reply }));
    async function resolveRequest({ name, input }) {
      try {
        const contract = requestContracts?.get(name);
        contract?.validate('input', input);
        const value = await request({ name, input: structuredClone(input) });
        const json = JSON.stringify(value, (_key, item) => {
          if (item === undefined || typeof item === 'function' || typeof item === 'symbol' ||
              (typeof item === 'number' && !Number.isFinite(item))) {
            throw new Error('The request handler must return a JSON value.');
          }
          return item;
        });
        const result = JSON.parse(json);
        contract?.validate('reply', result);
        return { result };
      } catch (error) {
        return { failure: String(error?.message ?? error) };
      }
    }
    try {
      dispatchWorkflow(messages, trigger);
      capture.advance();
      let started = 0;
      for (let index = 0; index < requests.length; index++) {
        while (started < requests.length && started - index < requestConcurrency) {
          const next = requests[started++];
          next.response = resolveRequest(next);
        }
        const { response, reply } = requests[index];
        requests[index] = undefined;
        const { result, failure } = await response;
        reply(result, failure);
        capture.advance();
      }
      return capture.result();
    } finally {
      capture.finish();
    }
  }

  function projectFilePath(path) {
    if (!project) throw new Error('Open a Pd patch first.');
    const relative = pathSegments(path).join('/');
    return `${project.directory}/${relative}`;
  }

  function readFile(path) {
    return fs.readFile(projectFilePath(path));
  }

  function stageWorkflowFiles(files = new Map(), freshOutputs = []) {
    if (!project) throw new Error('Open a Pd patch first.');
    const base = project.entry.slice(0, project.entry.lastIndexOf('/') + 1);
    return stageProjectFiles(files, base, freshOutputs);
  }

  function stageProjectFiles(files, base = '', freshOutputs = []) {
    for (const path of freshOutputs) {
      if (files.has(path)) throw new Error(`Cannot attach a file at fresh output path ${path}.`);
    }
    const staged = [...freshOutputs.map((path) => [path, undefined]), ...files].map(([path, bytes]) => {
      const filename = projectFilePath(base + path);
      const stat = fs.analyzePath(filename);
      if (stat.exists && !fs.isFile(stat.object.mode)) throw new Error(`Expected a regular workflow file at ${path}.`);
      const original = stat.exists ? fs.readFile(filename) : undefined;
      return { filename, bytes, original };
    });
    const folders = [];
    const written = [];
    function ensureFolder(path) {
      if (fs.analyzePath(path).exists) return;
      ensureFolder(path.slice(0, path.lastIndexOf('/')));
      fs.mkdir(path);
      folders.push(path);
    }
    function restore(commitOutputs = false) {
      for (const { filename, bytes, original } of written.reverse()) {
        if (bytes === undefined && commitOutputs) continue;
        if (original !== undefined) {
          ensureFolder(filename.slice(0, filename.lastIndexOf('/')));
          fs.writeFile(filename, original);
        } else if (fs.analyzePath(filename).exists) fs.unlink(filename);
      }
      for (const path of folders.reverse()) {
        const stat = fs.analyzePath(path);
        if (stat.exists && fs.isDir(stat.object.mode) && fs.readdir(path).length === 2) fs.rmdir(path);
      }
    }
    try {
      for (const file of staged) {
        if (file.bytes !== undefined) ensureFolder(file.filename.slice(0, file.filename.lastIndexOf('/')));
        written.push(file);
        if (file.bytes !== undefined) fs.writeFile(file.filename, file.bytes);
        else if (file.original !== undefined) fs.unlink(file.filename);
      }
    } catch (error) {
      restore();
      throw error;
    }
    return restore;
  }

  function readWorkflowOutputs(paths, { files, binaryOutputs } = {}) {
    if (!project) throw new Error('Open a Pd patch first.');
    const base = project.entry.slice(0, project.entry.lastIndexOf('/') + 1);
    return Object.fromEntries(paths.map((path) => {
      try {
        const filename = projectFilePath(base + path);
        if (!fs.analyzePath(filename).exists) throw new Error('The patch did not produce the file.');
        const bytes = fs.readFile(filename);
        const value = binaryOutputs?.has(path) ? { byteLength: bytes.byteLength } :
          readDataFile(decodeData(bytes), jsonFileFormat(path) ?? 'text');
        files?.set(path, bytes);
        return [path, value];
      } catch (error) {
        throw new Error(`Could not read workflow output ${path}: ${error.message ?? String(error)}`);
      }
    }));
  }

  function validateWorkflowFiles(contracts, attachments) {
    if (!project) throw new Error('Open a Pd patch first.');
    const base = project.entry.slice(0, project.entry.lastIndexOf('/') + 1);
    for (const [path, { format, delimiter, validate }] of contracts) {
      let value;
      try {
        const filename = projectFilePath(base + path);
        if (!attachments?.has(path) && !fs.analyzePath(filename).exists) throw new Error('The file does not exist.');
        const bytes = attachments?.get(path) ?? fs.readFile(filename);
        if (format === 'binary') {
          value = { byteLength: typeof bytes === 'string' ? module.lengthBytesUTF8(bytes) : bytes.byteLength };
        } else {
          value = readDataFile(typeof bytes === 'string' ? bytes : decodeData(bytes), format, delimiter);
        }
      } catch (error) {
        throw new Error(`Could not read workflow file input ${path}: ${error.message ?? String(error)}`, { cause: error });
      }
      validate?.(value, path);
    }
  }

  function inspectArray(canvas, index, offset, count, expected) {
    if (![index, offset, count].every(Number.isSafeInteger) || index < 0 ||
        index > 2147483647 || offset < 0 || offset > 2147483647 || count < 0 || count > 1000) {
      throw new Error('Invalid array page.');
    }
    let properties;
    module.onPdArrayEditor = (value) => { properties = value; };
    try {
      if (!module._pd_browser_array_inspect(canvas, index, offset, count)) {
        throw new Error('The array is unavailable.');
      }
      if (expected !== undefined && properties.id !== expected) throw new Error('The array has changed.');
      return properties;
    } finally {
      module.onPdArrayEditor = undefined;
    }
  }

  return {
    blockSize, open, close, snapshot, send, runWorkflow, runWorkflowAsync,
    sendData(receiver, value) {
      if (!isPdReceiverName(receiver)) throw new Error('Enter a Pd receiver name.');
      dispatchWorkflow([{ receiver, json: encodeJSON(value, 'Pd input') }]);
    },
    dataResults() {
      return Object.fromEntries(project?.returns ?? []);
    },
    receivers() {
      const canvas = getCanvas([]);
      const names = new Map();
      module.onPdReceiver = (name, literal) => {
        if (!isPdReceiverName(name)) return;
        names.set(name, literal || names.get(name) === true);
      };
      try {
        module._pd_browser_receivers(canvas);
      } finally {
        module.onPdReceiver = undefined;
      }
      return [...names.keys()].sort().map((name) => ({ name, literal: names.get(name) }));
    },
    hasReceiver: (name) => Boolean(receiverExists(name)),
    dataPortNames: (pointer) => module.pdDataPortNames?.(pointer),
    find(path, query, whole, index = 0) {
      if (typeof query !== 'string' || query.includes('\0') || !Number.isInteger(index) ||
          index < 0 || index > 2147483647) throw new Error('Invalid Pd search.');
      return findLocation(() => findBoxes(getCanvas(path), query, Number(Boolean(whole)), index));
    },
    findLastError() {
      return findLocation(() => module._pd_browser_find_error(getCanvas([])));
    },
    findObject(pointer) {
      return findLocation(() => module._pd_browser_find_object(getCanvas([]), pointer)).match;
    },
    canvasProperties(path) {
      return canvasProperties(editableCanvas(path));
    },
    arrayProperties(path, index, offset = 0, count = 0, expected) {
      return inspectArray(editableCanvas(path), index, offset, count, expected);
    },
    applyConfig(path, source) {
      if (!project) throw new Error('Open a Pd patch first.');
      module.pdDataApplyConfig(`${project.directory}/${pathSegments(path).join('/')}`, source);
    },
    midiInput(port, bytes) {
      if (!bytes.length || !Number.isInteger(port) || port < 0 || port > 4095) return;
      for (const byte of bytes) module._libpd_midibyte(port, byte);
      const [status, data1, data2] = bytes;
      const channel = (port << 4) | (status & 15);
      if (status >= 0xf8) {
        module._libpd_sysrealtime(port, status);
        return;
      }
      switch (status & 0xf0) {
        case 0x80: module._libpd_noteon(channel, data1, 0); break;
        case 0x90: module._libpd_noteon(channel, data1, data2); break;
        case 0xa0: module._libpd_polyaftertouch(channel, data1, data2); break;
        case 0xb0: module._libpd_controlchange(channel, data1, data2); break;
        case 0xc0: module._libpd_programchange(channel, data1); break;
        case 0xd0: module._libpd_aftertouch(channel, data1); break;
        case 0xe0: module._libpd_pitchbend(channel, (data1 | (data2 << 7)) - 8192); break;
      }
    },
    files() {
      if (!project) return [];
      return listTree(fs, project.directory);
    },
    source() {
      if (!project) throw new Error('Open a Pd patch first.');
      return projectSource();
    },
    snapshotFiles() {
      if (!project) throw new Error('Open a Pd patch first.');
      const source = projectSource();
      return new Map(listTree(fs, project.directory).map((path) =>
        [path, path === project.entry ? source : readFile(path)]));
    },
    fileEntries() {
      const folders = [];
      const files = project ? listTree(fs, project.directory, '', folders) : [];
      return { files, folders: folders.sort() };
    },
    saveAs(path, companions) {
      if (!project) throw new Error('Open a Pd patch first.');
      const parts = pathSegments(path);
      const name = parts.pop();
      if (!name.endsWith('.pd')) throw new Error('Choose a Pd file name.');
      const parent = [project.directory, ...parts].join('/');
      const restore = companions?.size ? stageProjectFiles(companions) : undefined;
      try {
        fs.mkdirTree(parent);
        if (!saveAs(project.canvas, name, parent)) throw new Error('Pd could not save the patch.');
      } catch (error) {
        restore?.();
        throw error;
      }
      project.entry = path;
      return fs.readFile(`${parent}/${name}`, { encoding: 'utf8' });
    },
    readFile, readWorkflowOutputs, stageWorkflowFiles, validateWorkflowFiles,
    addProjectFiles(files) {
      for (const path of files.keys()) {
        if (fs.analyzePath(projectFilePath(path)).exists) throw new Error(`A project file or folder already exists at ${path}.`);
      }
      stageProjectFiles(files);
    },
    finishDialog(id, selection) {
      const pending = dialogs.get(id);
      if (!pending || !project || !selection) {
        dialogs.delete(id);
        return false;
      }
      const { receiver, mode } = pending;
      const complete = (args) => {
        dialogs.delete(id);
        return send(receiver, 'callback', args);
      };
      if (mode === 3) {
        const parts = pathSegments(selection);
        const path = parts.pop();
        const parent = [project.directory, ...parts].join('/');
        fs.mkdirTree(parent);
        const existing = fs.analyzePath(`${parent}/${path}`);
        if (existing.exists && fs.isDir(existing.object.mode)) throw new Error('Enter a file name.');
        return complete([`${parent}/${path}`]);
      }
      if (Array.isArray(selection.paths)) {
        if (!selection.paths.length || (mode !== 2 && selection.paths.length !== 1)) {
          throw new Error('Choose a project file or directory.');
        }
        const paths = selection.paths.map((path) => {
          const relative = path === '' && mode === 1 ? '' : '/' + pathSegments(path).join('/');
          const absolute = project.directory + relative;
          const stat = fs.analyzePath(absolute);
          if (!stat.exists || (mode === 1) !== fs.isDir(stat.object.mode)) {
            throw new Error('The selected project entry is unavailable.');
          }
          return absolute;
        });
        return complete(paths);
      }
      if (!selection.size) return false;
      const directory = `${project.directory}/selection-${id}`;
      const paths = [];
      for (const [relative, bytes] of selection) {
        const segments = pathSegments(relative);
        const name = segments.pop();
        const parent = [directory, ...segments].join('/');
        fs.mkdirTree(parent);
        const path = `${parent}/${name}`;
        fs.writeFile(path, bytes);
        paths.push(path);
      }
      const [first] = paths;
      const args = mode === 2 ? paths : [mode === 1 ? directory + '/' + [...selection.keys()][0].split('/')[0] : first];
      return complete(args);
    },
    values(path) {
      return frame(getCanvas(path)).values;
    },
    presentation(base, layers) {
      const root = getCanvas(base);
      return layers.map(({ path, columns, ...drawing }) => ({
        path, drawing, ...frame(getCanvas([...base, ...path]), columns, root, drawing),
      }));
    },
    boxDraft(path, { index = -1, expected, kind, type, x = 0, y = 0, columns = -1, text = null, selected = true }) {
      const canvas = getCanvas(path);
      if (expected !== undefined && !module._pd_browser_box_matches(canvas, index, expected)) return;
      if (!Number.isInteger(columns) || columns < -1 || columns > 32767 ||
          (text !== null && (typeof text !== 'string' || text.includes('\0')))) return;
      let box, scene;
      module.onPdDraftScene = (geometry) => {
        box = geometry;
        scene = drawingScene(box.advance ? { advance: box.advance, lineHeight: box.lineHeight } : undefined);
        module.onPdDraw = scene.command;
      };
      try {
        const drawn = kind ? draftControl(canvas, kind) : draftBox(canvas, index, type, x, y, columns, text, Number(selected));
        if (drawn) {
          return { ...box, shapes: scene.shapes() };
        }
      } finally {
        module.onPdDraftScene = module.onPdDraw = undefined;
      }
    },
    nextArrayName(path) {
      editableCanvas(path);
      return nextArrayName();
    },
    widgetEvent(base, path, index, phase, x, y, shift, alt, key = 0) {
      if (![0, 1, 2, 3].includes(phase) || !Number.isSafeInteger(index) || index < 0 ||
          !Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(key) || key < 0 || key > 127) return {};
      const root = getCanvas(base), canvas = getCanvas([...base, ...path]);
      const bounded = (value) => Math.round(Math.max(-1000000, Math.min(1000000, value)));
      const result = module._pd_browser_widget_event(root, canvas, index, phase, bounded(x), bounded(y),
        Number(Boolean(shift)), Number(Boolean(alt)), key);
      return { handled: Boolean(result), keyboard: result === 2 };
    },
    plotPointer(path, phase, x, y, shift, alt) {
      if (![0, 1, 2].includes(phase) || !Number.isFinite(x) || !Number.isFinite(y)) return {};
      const clamp = (n) => Math.max(0, Math.min(1, n));
      const handled = Boolean(module._pd_browser_array_pointer(getCanvas(path),
        phase, clamp(x), clamp(y), Number(Boolean(shift)), Number(Boolean(alt))));
      return { handled, source: phase === 2 && handled ? saveProject() : undefined };
    },
    scalarPointer(base, path, phase, x, y, shift, alt, doubleClick = false) {
      if (![0, 1, 2].includes(phase) || !Number.isFinite(x) || !Number.isFinite(y)) return {};
      const root = getCanvas(base), target = getCanvas([...base, ...path]);
      if (phase && (scalarDrag?.root !== root || scalarDrag.target !== target)) return {};
      if (phase === 0) scalarDrag = scalarFocus = undefined;
      const bounded = (value) => Math.round(Math.max(-1000000, Math.min(1000000, value)));
      const hit = module._pd_browser_scalar_pointer(root, target, phase,
        bounded(x), bounded(y), Number(Boolean(shift)), Number(Boolean(alt)), Number(Boolean(doubleClick)), 0);
      if (phase === 0 && hit) {
        scalarDrag = { root, target };
        if (hit === 2) scalarFocus = scalarDrag;
      }
      if (phase === 2) scalarDrag = undefined;
      return { handled: Boolean(hit), keyboard: hit === 2, source: phase === 2 && hit ? saveProject() : undefined };
    },
    scalarKey(base, path, code) {
      if (!Number.isInteger(code) || !(code === 8 || code === 10 || (code >= 32 && code < 127))) return {};
      const root = getCanvas(base), target = getCanvas([...base, ...path]);
      if (scalarFocus?.root !== root || scalarFocus.target !== target) return {};
      const handled = Boolean(module._pd_browser_scalar_pointer(root, target, 3, 0, 0, 0, 0, 0, code));
      return { handled, source: handled ? saveProject() : undefined };
    },
    atom(path, index, text) {
      if (typeof text !== 'string' || text.includes('\0')) throw new Error('Enter valid atom text.');
      return Boolean(atomInput(getCanvas(path), index, text));
    },
    edit(path, operation, args) {
      const canvas = ['window-bounds', 'zoom'].includes(operation) ? getCanvas(path) : editableCanvas(path);
      let selection;
      switch (operation) {
        case 'font': {
          const [size, stretch, axis] = args;
          if (![8, 10, 12, 16, 24, 36].includes(size) || !Number.isSafeInteger(stretch) ||
              ![1, 2, 3].includes(axis)) throw new Error('Invalid Pd font or stretch settings.');
          if (size !== module._pd_browser_font_size(canvas) || (stretch && stretch !== 100)) {
            module._pd_browser_font(canvas, size, stretch ? Math.max(20, Math.min(500, stretch)) : 0, axis);
          }
          break;
        }
        case 'zoom': {
          const [factor] = args;
          if (![1, 2].includes(factor)) throw new Error('Pd zoom must be 1× or 2×.');
          module._pd_browser_zoom(canvas, factor);
          return { snapshot: snapshot(path) };
        }
        case 'paste':
        case 'duplicate':
          selection = clipboard(canvas, operation, args[0]);
          break;
        case 'cut':
        case 'paste-replace':
        case 'clear-selection':
          if (args[0].length) dialogs.clear();
          selection = clipboard(canvas, operation, args[0]);
          break;
        case 'undo':
        case 'redo':
          module._pd_browser_history(canvas, Number(operation === 'redo'));
          break;
        case 'connect-selection':
        case 'triggerize': {
          const [indices, cord] = args;
          const ports = cord ?? [-1, -1, -1, -1];
          if (cord && (cord.length !== 4 || !cord.every((value) =>
            Number.isInteger(value) && value >= 0 && value <= 2147483647))) throw new Error('Invalid Pd connection.');
          const selector = operation === 'triggerize' ? 'triggerize' : 'connect_selection';
          selection = withReportedSelection(indices, (address, count) => {
            if (!selectionCommand(canvas, selector, address, count, ...ports)) {
              throw new Error('The Pd selection has changed.');
            }
          });
          break;
        }
        case 'create-array': {
          const [x, y, settings] = args;
          checkBoxPosition(x, y);
          const { escapedName, length, flags } = arrayFormat(settings);
          createArray(canvas, escapedName, length, flags, Number(Boolean(settings.lastGraph)), x, y);
          break;
        }
        case 'array-properties': {
          const [relative, index, settings, expected] = args;
          const graph = editableCanvas([...path, ...relative]);
          inspectArray(graph, index, 0, 0, expected);
          const { escapedName, length, flags } = arrayFormat(settings);
          if (!editArray(graph, index, escapedName, length, flags, Number(Boolean(settings.remove)))) {
            throw new Error('Pd could not apply the array properties.');
          }
          break;
        }
        case 'array-values': {
          const [relative, index, offset, values, expected] = args;
          const graph = editableCanvas([...path, ...relative]);
          const { length } = inspectArray(graph, index, offset, 0, expected);
          if (!Array.isArray(values) || !values.length || values.length > 1000 ||
              values.length > length - offset || !values.every((value) =>
                typeof value === 'number' && Number.isFinite(Math.fround(value)))) {
            throw new Error('Enter finite Pd values within the array.');
          }
          const memory = module._malloc(values.length * Float32Array.BYTES_PER_ELEMENT);
          if (!memory) throw new Error('Pd could not allocate the array values.');
          try {
            module.HEAPF32.set(values, memory / Float32Array.BYTES_PER_ELEMENT);
            if (!module._pd_browser_array_write(graph, index, offset, memory, values.length)) {
              throw new Error('Pd could not update the array values.');
            }
          } finally {
            module._free(memory);
          }
          break;
        }
        case 'window-bounds': {
          const [x, y, width, height] = args;
          if (![x, y, width, height].every((value) => Number.isInteger(value) && Math.abs(value) <= 1000000) ||
              width <= 5 || height <= 5) throw new Error('Invalid Pd window bounds.');
          module._pd_browser_window_bounds(canvas, x, y, width, height);
          break;
        }
        case 'canvas-properties': {
          const [childIndex, settings, expected] = args;
          const relative = Array.isArray(childIndex) ? childIndex : [childIndex];
          const target = childIndex === null ? canvas : editableCanvas([...path, ...relative]);
          if (expected !== undefined && target !== expected) throw new Error('The graph has changed.');
          applyCanvasProperties(target, settings);
          break;
        }
        case 'create': {
          const [kind, x, y, text, connection] = args;
          if (!putItems.has(kind) || kind === 'array' || typeof text !== 'string' || text.includes('\0')) {
            throw new Error('Enter valid Pd box text.');
          }
          checkBoxPosition(x, y);
          const dsp = module._pd_browser_dsp_state();
          if (dsp) send('pd', 'dsp', [0]);
          try {
            const id = create(canvas, kind, x, y, text);
            if (id < 0) throw new Error('Pd could not create the box.');
            if (connection && module._pd_browser_box_matches(canvas, connection.index, connection.expected)) {
              module._pd_browser_wire(canvas, connection.index, 0, id, 0, 1, 0);
            }
            module._pd_browser_record_create(canvas, id);
          } finally {
            if (dsp) send('pd', 'dsp', [1]);
          }
          break;
        }
        case 'move':
          if (!module._pd_browser_move(canvas, ...args)) throw new Error('Box could not be moved.');
          break;
        case 'move-selection': {
          const [indices, dx, dy] = args;
          if (![dx, dy].every((value) => Number.isInteger(value) && Math.abs(value) <= 65535) ||
              !withIndices(indices, (address, count) => module._pd_browser_move_selection(canvas, address, count, dx, dy))) {
            throw new Error('The selected boxes could not be moved.');
          }
          selection = indices;
          break;
        }
        case 'tidy':
          if (!withIndices(args[0], (address, count) => module._pd_browser_tidy(canvas, address, count))) {
            throw new Error('Pd could not tidy this selection.');
          }
          selection = args[0];
          break;
        case 'width': {
          const [index, width, expected] = args;
          if (!Number.isInteger(width) || width < 1 || width > 32767 ||
              (expected !== undefined && !module._pd_browser_box_matches(canvas, index, expected)) ||
              !module._pd_browser_resize_box(canvas, index, width)) {
            throw new Error('The Pd box could not be resized.');
          }
          break;
        }
        case 'text': {
          const [index, text, expected] = args;
          if (typeof text !== 'string' || text.includes('\0')) throw new Error('Enter valid Pd box text.');
          if (expected !== undefined && !module._pd_browser_box_matches(canvas, index, expected)) {
            throw new Error('The Pd box has changed.');
          }
          const result = editText(canvas, index, text);
          if (result === -2) throw new Error('Use pd followed by the new name to rename this subpatch.');
          if (result === -3) throw new Error('Disconnect incompatible cords before changing the box type.');
          if (result === -4) throw new Error('Pd could not allocate the replacement connections.');
          if (result !== 1) throw new Error('Enter a valid object, message, or comment.');
          break;
        }
        case 'delete':
          dialogs.clear();
          if (!module._pd_browser_delete(canvas, ...args)) throw new Error('Box could not be removed.');
          break;
        case 'wire':
          if (!module._pd_browser_wire(canvas, ...args, 1)) throw new Error('These ports cannot be connected or disconnected.');
          break;
        default: throw new Error(`Unknown editing action: ${operation}`);
      }
      return { snapshot: snapshot(path), source: saveProject(), selection };
    },
    copy(path, indices) {
      clipboard(getCanvas(path), 'copy', indices);
      return module._pd_browser_clipboard_contents();
    },
    dsp(enabled) {
      send('pd', 'dsp', [Number(enabled)]);
      return Boolean(module._pd_browser_dsp_state());
    },
    click(path, index) {
      return Boolean(module._pd_browser_click(getCanvas(path), index));
    },
    float(path, index, value) {
      if (!Number.isFinite(value)) throw new Error('Pd floats must be finite.');
      return Boolean(module._pd_browser_float(getCanvas(path), index, value));
    },
    process(input, output) {
      module.HEAPF32.set(input, inputPtr / Float32Array.BYTES_PER_ELEMENT);
      module._libpd_process_raw(inputPtr, outputPtr);
      // Pd may grow linear memory while evaluating a scheduled message.
      const start = outputPtr / Float32Array.BYTES_PER_ELEMENT;
      output.set(module.HEAPF32.subarray(start, start + outputLength));
    },
  };
}
