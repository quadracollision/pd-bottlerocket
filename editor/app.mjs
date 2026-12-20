import { PdAudio } from './pd-audio.mjs';
import { arrayPageSize, bindArrayList, parsePdNumber } from './array-list.mjs';
import { parseJson } from './data-files.mjs';
import { isRecord } from './data-json.mjs';
import { loadFlow } from './pd-flow.mjs';
import { createFilePanel } from './file-panel.mjs';
import {
  hasDefaultOperation, relativeFlowPath, runtimeInterface, runtimeInputsPath, validateWorkflowSteps,
  workflowCommandOptions, workflowInputMessages, workflowOperation,
} from './flow-inputs.mjs';
import { pdMenus } from './pd-menu.mjs';
import { dataLibraryEnabled } from './pd-edition.mjs';
import { attachMidi } from './pd-midi.mjs';
import { isPdReceiverName } from './pd-message.mjs';
import { putGroups, putItems } from './pd-put.mjs';
import { hasPdWorkflow } from './pd-source.mjs';
import { centerWindow, enableWindowControls, keepWindowVisible, setWindowGeometry, windowHeaderHeight } from './pd-window.mjs';
import { PatchView } from './patch-view.mjs?v=f84eb00';
import { projectZip, readProjectZip } from './project-zip.mjs';
import { loadTkFont } from './tk-font.mjs';
import { workflowErrorDetails, workflowNodeLocation, workflowStepError } from './workflow-errors.mjs';
import { workflowOutputFiles } from './workflow-output.mjs';
import {
  compiledWorkflowDescriptor, compiledWorkflowFilename, embeddedWorkflowEntries, inspectWorkflowWorker, loadPdWorkflow,
  loadWorkflowProject, matchesCompiledPatch,
  nativeDescriptorOptions, nativeTestRuntime, nativeWorkflowEntry, openWorkflowWorker,
  parsePdWorkflowContract, pdWorkflowContractSuffix, testWorkflowWorker,
  workflowDescriptorPaths, workflowPatchFiles,
} from './workflow-runtime.mjs';

const byId = (id) => document.getElementById(id);
if (!dataLibraryEnabled) document.documentElement.classList.add('vanilla-edition');
const status = byId('status');
const source = byId('source');
const checkSource = byId('check-source');
const testSource = byId('test-source');
const runSource = byId('run-source');
const sourceCheckStatus = byId('source-check-status');
const viewSourceError = byId('view-source-error');
const sourceErrorDialog = byId('source-error-dialog');
const sourceErrorText = byId('source-error-text');
const companionDrafts = new Map();
const discardCompanionDraft = byId('discard-companion-draft');
const companionSourceControls = byId('companion-source-controls');
const companionSourceFile = byId('companion-source-file');
const applySource = byId('apply');
const log = byId('log');
const logLevel = byId('console-level');
const logEntries = [];
const logLimit = 18000;
let logLength = 0, logFrame;
const audioButton = byId('audio');
const microphoneButton = byId('microphone');
const graphTab = byId('graph-tab');
const sourceTab = byId('source-tab');
const desktop = byId('workspace');
const graphPopup = byId('canvas-popup');
const consoleWindow = byId('pd-console');
const findWindow = byId('find-window');
const findInput = byId('find-text');
const findResult = byId('find-result');
const rootWindow = { key: '', trail: [], path: [], shell: byId('patch-window'), graph: byId('graph') };
const patchWindows = new Map([['', rootWindow]]);
let activeWindow = rootWindow, view, frontWindow;
let clipboardContents = 0;
const editShortcuts = {
  x: 'cut', c: 'copy', v: 'paste', a: 'select-all', d: 'duplicate', k: 'connect-selection', t: 'triggerize',
};
let windowOrder = 0, session = 0;
let context, audio, microphone;
let current, files = new Map(), savedPatchFile;
let currentWorkflow, currentRuntime;
let manifestTest;
let sourceCheck;
const workflowDrafts = new Map();
const workflowFileRows = new Map();
let openedExample;
let busy = false, dsp = false, sourceView = false;
let valuesPending = false;
let boundsTask;
const dialogQueue = [];
const chooseFile = createFilePanel(byId('pd-file-dialog'));
let fileTask = false;
let boxEditor;
let fontEditor;
let consoleFontSize = 12;
const canvasEditors = new Map();
const arrayWindows = new Map();
const newArrayEditors = new Map();
let popupTarget;
let findTarget, lastFind, searching = false, consoleQuery;
const findHistory = [];
let findHistoryIndex = 0;
const canvasIndices = () => activeWindow.path;
const menus = pdMenus(byId('pd-menu-popups'), () => frontWindow, prepareWindowMenus);

function report(message) {
  status.textContent = message;
}

function drawLog() {
  logFrame = undefined;
  const level = Number(logLevel.value);
  const content = document.createDocumentFragment();
  for (const entry of logEntries) {
    if (level !== 4 && entry.level > level) continue;
    const line = document.createElement('span');
    line.dataset.level = entry.level;
    if (consoleQuery) {
      let offset = 0;
      for (const match of entry.text.matchAll(consoleQuery)) {
        const mark = document.createElement('mark');
        mark.textContent = match[0];
        line.append(entry.text.slice(offset, match.index), mark);
        offset = match.index + match[0].length;
      }
      line.append(entry.text.slice(offset));
    } else line.textContent = entry.text;
    content.append(line);
  }
  log.replaceChildren(content);
  log.scrollTop = log.scrollHeight;
}

function print(text, level = 2) {
  const last = logEntries.at(-1);
  if (last?.level === level) last.text += text;
  else logEntries.push({ text, level });
  logLength += text.length;
  while (logLength - logEntries[0].text.length >= logLimit) {
    logLength -= logEntries.shift().text.length;
  }
  if (logLength > logLimit) {
    logEntries[0].text = logEntries[0].text.slice(logLength - logLimit);
    logLength = logLimit;
  }
  logFrame ??= requestAnimationFrame(drawLog);
}

function showError(error) {
  report(error.message);
  print(`\n${error.message}\n`, 1);
  showConsole(true);
}

async function run(action) {
  try {
    return await action();
  } catch (error) {
    showError(error);
  }
}

function startControlClock(event) {
  if (event.isTrusted && context?.state === 'suspended') {
    context.resume().catch(showError);
  }
}

function canEditText(object) {
  return object && object.type >= 0 && object.type <= 2 &&
    (!object.subpatch || object.abstraction || /^pd(?:\s|$)/.test(object.text));
}

function cordPorts({ from, outlet, to, inlet }) {
  return [from, outlet, to, inlet];
}

async function refreshPointer(result, generation) {
  if (session !== generation) return;
  if (result.source !== undefined) {
    source.value = result.source;
    files.set(current, result.source);
  }
  if (result.handled) await refreshValues();
  return result;
}

function attachPatchView(model) {
  const { graph, shell } = model;
  menus.mount(shell);
  const layerIndices = (path) => path.map(({ id }) => id);
  const indicesFor = (path) => [...model.path, ...layerIndices(path)];
  const unavailable = () => busy || patchWindows.get(model.key) !== model;
  const dispatch = (method, args) => run(async () => {
    if (unavailable()) return false;
    const result = await audio.command(method, ...args);
    await refreshValues();
    return result;
  });
  const pointer = (method, args) => run(async () => {
    if (unavailable()) return;
    const generation = session;
    const result = await audio.command(method, ...args);
    return refreshPointer(result, generation);
  });
  model.view = new PatchView(graph.querySelector('.plane'), graph.querySelector('.pd-cords'),
    graph.querySelector('.pd-nodes'), {
      click: (id, path) => dispatch('click', [indicesFor(path), id]),
      float: (id, value, path) => dispatch('float', [indicesFor(path), id, value]),
      atom: (id, value, path) => dispatch('atom', [indicesFor(path), id, value]),
      open: (id, label, path) => run(() => openPatchWindow(model, [...layerIndices(path), id])),
      graphMenu: (object, path, event) => showGraphMenu(model, object, layerIndices(path), event),
      plotPointer: (path, ...args) => pointer('plotPointer', [indicesFor(path), ...args]),
      scalarPointer: (path, ...args) => pointer('scalarPointer', [model.path, layerIndices(path), ...args]),
      scalarKey: (path, key) => pointer('scalarKey', [model.path, layerIndices(path), key]),
      widgetEvent: (id, path, ...args) => pointer('widgetEvent', [model.path, layerIndices(path), id, ...args]),
      select: () => { if (activeWindow === model) reflectEditMenu(); },
      wiring: () => report('Connect to an inlet. Press Escape to cancel.'),
      edit: (operation, args) => run(() => editPatch(operation, args, model)),
      canEditText,
      preview: (geometry) => patchWindows.get(model.key) === model
        ? audio.command('boxDraft', model.path, geometry) : undefined,
      commitDraft: async (operation, args) => {
        const saved = await editPatch(operation, args, model);
        if (saved) {
          const id = operation === 'text' ? args[0] : model.view.snapshot.nodes.at(-1)?.id;
          model.view.select(id);
          if (operation === 'create' && args[0] === 'floatatom') {
            model.view.elements.get(id)?.focus({ preventScroll: true });
          }
        }
        return saved;
      },
    });
  enableWindowControls(shell, () => focusPatchWindow(model), () => {
    model.pendingBounds = [shell.offsetLeft, shell.offsetTop, shell.clientWidth,
      Math.max(0, shell.clientHeight - windowHeaderHeight(shell))];
    run(flushWindowBounds);
  });
  graph.addEventListener('pointerdown', startControlClock);
  graph.addEventListener('contextmenu', (event) => {
    if (event.target.closest('.pd-node')) return;
    event.preventDefault();
    showGraphMenu(model, undefined, [], event);
  });
  graph.addEventListener('keydown', (event) => {
    startControlClock(event);
    if (event.key === 'Escape' && model.view.endRegion) {
      event.preventDefault();
      model.view.endRegion();
      return;
    }
    const { selected, selectedIds, selectedCord, edit, snapshot, draft } = model.view;
    if (draft?.control && !draft.finishing && ['Escape', 'Enter'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Escape') model.view.endDraft(draft, true);
      else draft.commit();
      return;
    }
    if (!edit) return;
    if (event.key === 'Escape' && model.view.wiring) {
      event.preventDefault();
      model.view.cancelWire();
      return;
    }
    if (event.key === 'Escape' && selectedCord) {
      event.preventDefault();
      model.view.selectCord(undefined);
    }
    if (['Delete', 'Backspace'].includes(event.key) && (selectedIds.length || selectedCord) &&
        !event.defaultPrevented && !event.isComposing && !event.target.closest('input, textarea, select, [contenteditable]')) {
      event.preventDefault();
      run(() => selectedCord ? editPatch('wire', [...cordPorts(selectedCord), 0], model) :
        editPatch('clear-selection', [selectedIds], model));
    }
    if (selected !== undefined && ['Enter', 'F2'].includes(event.key) && event.target.classList.contains('pd-node')) {
      event.preventDefault();
      model.view.beginText(snapshot.nodes[selected]);
    }
  });
}

attachPatchView(rootWindow);
view = rootWindow.view;

function raiseWindow(shell) {
  if (frontWindow === shell) return;
  menus.close();
  frontWindow?.classList.remove('active');
  frontWindow = shell;
  shell.classList.add('active');
  shell.style.zIndex = ++windowOrder;
}

function reflectEditMenu() {
  const object = view.snapshot?.nodes[view.selected];
  for (const action of ['undo', 'redo']) {
    const label = view.snapshot?.[action]?.replace(/^\{(.*)\}$/, '$1');
    byId(action).disabled = !label || sourceView;
    const title = action === 'undo' ? 'Undo' : 'Redo';
    byId(`${action}-label`).textContent = label ? `${title} ${label}` : title;
  }
  byId('edit').setAttribute('aria-pressed', String(view.edit));
  const hasSelection = view.edit && view.selectedIds.length > 0;
  const hasCord = view.edit && Boolean(view.selectedCord);
  byId('remove').disabled = (!hasSelection && !hasCord) || sourceView;
  byId('remove').textContent = hasCord ? 'Delete cord' : view.selectedIds.length > 1 ? 'Delete boxes' : 'Delete box';
  for (const action of ['cut', 'copy', 'duplicate']) byId(action).disabled = !hasSelection || sourceView;
  byId('paste').disabled = !clipboardContents || sourceView;
  byId('paste-replace').disabled = !hasSelection || clipboardContents !== 1 || sourceView;
  byId('select-all').disabled = !view.elements.size || sourceView;
  byId('tidy').disabled = !view.elements.size || sourceView;
  byId('zoom-in').disabled = !view.snapshot || view.zoom === 2 || sourceView;
  byId('zoom-out').disabled = !view.snapshot || view.zoom === 1 || sourceView;
  byId('connect-selection').disabled = !hasSelection || view.selectedIds.length > 3 || sourceView;
  byId('triggerize').disabled = (!hasSelection && !hasCord) || sourceView;
  byId('edit-selected').disabled = !view.edit || !canEditText(object);
  byId('edit-config').disabled = !view.edit || !object?.config;
  byId('canvas-properties').textContent = object?.subpatch ? 'Graph properties' : 'Canvas properties';
}

function focusPatchWindow(model, keyboard = false) {
  raiseWindow(model.shell);
  setFindTarget(model);
  if (activeWindow !== model) {
    activeWindow = model;
    view = model.view;
    reflectEditMenu();
    for (const patch of patchWindows.values()) {
      patch.menuButton?.setAttribute('aria-pressed', String(patch === model));
    }
  }
  document.title = `${model.label ?? current ?? 'Patch'} – Pure Data`;
  if (keyboard && !sourceView) model.graph.focus({ preventScroll: true });
}

function titlePatchWindow(model, label) {
  model.label = label;
  model.shell.querySelector('.window-title').textContent = label;
  if (model !== rootWindow) model.shell.setAttribute('aria-label', label);
  if (model.menuButton) {
    model.menuButton.textContent = label;
    model.menuButton.title = label;
  }
  if (activeWindow === model) document.title = `${label} – Pure Data`;
}

function parentPatchWindow(model) {
  for (let length = model.trail.length - 1; length >= 0; length--) {
    const parent = patchWindows.get(model.trail.slice(0, length).join('/'));
    if (parent) return parent;
  }
}

function prepareWindowMenus(shell) {
  hideGraphMenu();
  const isConsole = shell === consoleWindow;
  if (isConsole) raiseWindow(shell);
  else focusPatchWindow([...patchWindows.values()].find((model) => model.shell === shell));
  for (const command of document.querySelectorAll('[data-patch-command]')) command.hidden = isConsole;
  byId('parent-window').disabled = isConsole || !parentPatchWindow(activeWindow);
  for (const model of patchWindows.values()) {
    model.menuButton?.setAttribute('aria-pressed', String(!isConsole && model === activeWindow));
  }
}

function listPatchWindows() {
  const buttons = [];
  const openCanvases = new Set([...patchWindows.values()].filter((model) => model !== rootWindow)
    .map(({ trail }) => trail.at(-1)));
  for (const model of patchWindows.values()) {
    model.view.setOpenCanvases(openCanvases);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'project-entry';
    button.style.paddingInlineStart = `${8 + model.trail.length * 12}px`;
    button.setAttribute('aria-pressed', String(activeWindow === model));
    button.addEventListener('click', () => {
      if (sourceView) setView(false);
      focusPatchWindow(model, true);
    });
    model.menuButton = button;
    titlePatchWindow(model, model.label);
    buttons.push(button);
  }
  byId('open-windows').replaceChildren(...buttons);
}

function showGraphMenu(model, object, path, event) {
  if (busy || !model.view.snapshot) return;
  focusPatchWindow(model);
  menus.close();
  popupTarget = { model, path: object ? [...path, object.id] : [] };
  byId('popup-open').disabled = !object;
  graphPopup.hidden = false;
  graphPopup.style.left = `${Math.max(0, Math.min(event.clientX, window.innerWidth - graphPopup.offsetWidth))}px`;
  graphPopup.style.top = `${Math.max(0, Math.min(event.clientY, window.innerHeight - graphPopup.offsetHeight))}px`;
  byId('popup-properties').focus({ preventScroll: true });
}

function hideGraphMenu() {
  graphPopup.hidden = true;
  const target = popupTarget;
  popupTarget = undefined;
  return target;
}

function closePatchWindow(model) {
  if (fontEditor?.model === model) closeFontEditor();
  closeNewArrayEditor(model);
  for (const editor of canvasEditors.values()) {
    if (editor.model === model) closeCanvasEditor(editor);
  }
  for (const array of arrayWindows.values()) {
    if (array.model === model) closeArrayWindows(array);
  }
  if (activeWindow === model) {
    focusPatchWindow(parentPatchWindow(model), true);
  }
  model.view.dispose();
  model.shell.remove();
  patchWindows.delete(model.key);
  if (findTarget === model) setFindTarget(activeWindow);
  if (lastFind?.model === model) {
    lastFind = undefined;
    byId('find-again').disabled = true;
  }
}

function patchTrail(parent, indices) {
  const trail = [...parent.trail];
  let nodes = parent.view.snapshot.nodes;
  let object;
  for (const index of indices) {
    object = nodes.find(({ id }) => id === index);
    if (!object?.subpatch) return;
    trail.push(object.canvasId);
    nodes = object.panel?.nodes ?? [];
  }
  return { trail, label: object?.text ?? parent.label };
}

async function openPatchWindow(parent, indices) {
  if (busy || patchWindows.get(parent.key) !== parent) return;
  let model;
  busy = true;
  try {
    let location = patchTrail(parent, indices);
    if (!location) {
      // Ordinary subpatches only expose their contents through a separate snapshot.
      const trail = [...parent.trail];
      let snapshot = parent.view.snapshot;
      let label;
      for (const [offset, index] of indices.entries()) {
        const object = snapshot.nodes.find(({ id }) => id === index);
        if (!object?.subpatch) return;
        trail.push(object.canvasId);
        label = object.text;
        if (offset + 1 < indices.length) {
          snapshot = await audio.command('snapshot', [...parent.path, ...indices.slice(0, offset + 1)]);
        }
      }
      location = { trail, label };
    }
    const { trail, label } = location;
    const key = trail.join('/');
    const existing = patchWindows.get(key);
    if (existing) {
      focusPatchWindow(existing, true);
      return existing;
    }
    const path = [...parent.path, ...indices];
    const snapshot = await audio.command('snapshot', path);
    const shell = byId('subpatch-window').content.firstElementChild.cloneNode(true);
    model = { key, trail, path, shell, graph: shell.querySelector('.graph') };
    shell.querySelector('.window-close').addEventListener('click', () => run(async () => {
      if (busy || !await model.view.commitText()) return;
      closePatchWindow(model);
      listPatchWindows();
    }));
    desktop.append(shell);
    patchWindows.set(key, model);
    attachPatchView(model);
    titlePatchWindow(model, label);
    setWindowGeometry(shell, snapshot.geometry);
    model.view.show(snapshot);
    focusPatchWindow(model, true);
    listPatchWindows();
  } finally {
    busy = false;
  }
  await refreshValues();
  return model;
}

async function locateCanvas(trail, get) {
  const path = [];
  let label = current;
  for (const canvasId of trail) {
    const parent = await get(path);
    const node = parent.nodes.find((node) => node.canvasId === canvasId);
    if (!node) return;
    path.push(node.id);
    label = node.text;
  }
  return { path, label };
}

async function refreshWindowSnapshots(edited, snapshot) {
  const snapshots = new Map([[edited.path.join('/'), snapshot]]);
  const get = async (path) => {
    const key = path.join('/');
    if (!snapshots.has(key)) snapshots.set(key, await audio.command('snapshot', path));
    return snapshots.get(key);
  };
  for (const model of patchWindows.values()) {
    const location = await locateCanvas(model.trail, get);
    if (!location) {
      closePatchWindow(model);
      continue;
    }
    const { path, label } = location;
    model.path = path;
    titlePatchWindow(model, label);
    model.view.show(await get(path));
  }
  for (const editor of canvasEditors.values()) {
    const location = await locateCanvas(editor.trail, get);
    if (!location) closeCanvasEditor(editor);
    else editor.path = location.path.slice(editor.model.path.length);
  }
  for (const array of arrayWindows.values()) {
    const location = await locateCanvas(array.trail, get);
    const snapshot = location && await get(location.path);
    const node = snapshot?.nodes.find((node) => node.arrayId === array.id);
    if (!node) closeArrayWindows(array);
    else {
      array.path = location.path.slice(array.model.path.length);
      array.index = node.id;
      array.onlyMember = snapshot.nodes.length === 1;
    }
  }
  listPatchWindows();
}

async function refreshValues() {
  if (!current || busy || valuesPending || sourceView) return;
  valuesPending = true;
  const generation = session;
  try {
    await Promise.all(Array.from(patchWindows.values(), async (model) => {
      const revision = model.view.revision;
      const frames = await audio.command('presentation', model.path, model.view.visibleLayers());
      if (generation === session && patchWindows.get(model.key) === model && model.view.revision === revision) {
        model.view.presentation(frames);
      }
    }));
  } finally {
    valuesPending = false;
  }
}

function reportCanvas(snapshot) {
  const number = snapshot.nodes.filter(({ type }) => type > 0).length;
  report(`${number} ${number === 1 ? 'box' : 'boxes'} · ${snapshot.cords.length} ${snapshot.cords.length === 1 ? 'cord' : 'cords'}`);
}

function setView(showSource) {
  resetSourceCheck();
  if (showSource) {
    focusPatchWindow(rootWindow);
    setEditing(false);
  }
  sourceView = showSource;
  desktop.classList.toggle('source-editing', showSource);
  graphTab.setAttribute('aria-pressed', String(!showSource));
  sourceTab.setAttribute('aria-pressed', String(showSource));
  byId('graph').hidden = showSource;
  byId('source-panel').hidden = !showSource;
  byId('edit').disabled = showSource;
  reflectEditMenu();
}

function setEditing(enabled) {
  view.setEditing(enabled);
  reflectEditMenu();
}

async function editPatch(operation, args, model = activeWindow) {
  if (!current || busy || patchWindows.get(model.key) !== model) return;
  busy = true;
  try {
    const preserveSelection = operation === 'font' || operation === 'zoom';
    const priorSelection = preserveSelection ? model.view.selectedIds : undefined;
    const priorCord = preserveSelection ? model.view.selectedCord : undefined;
    const { snapshot, source: updated, selection } = await audio.command('edit', model.path, operation, args);
    clipboardContents = snapshot.clipboard;
    if (updated !== undefined) {
      if (!sourceView || source.value === sourceText(files.get(current))) {
        if (sourceView && source.value !== updated) resetSourceCheck();
        source.value = updated;
      }
      files.set(current, updated);
    }
    if (operation === 'window-bounds') {
      const previous = model.view.snapshot.nodes;
      // Pd can reposition boxes on canvases with a bottom-aligned coordinate system.
      const boxesMoved = snapshot.nodes.length !== previous.length || snapshot.nodes.some((node, index) => {
        const before = previous[index].rect ?? previous[index];
        const after = node.rect ?? node;
        return before.x !== after.x || before.y !== after.y;
      });
      if (!boxesMoved) {
        model.view.snapshot.geometry = snapshot.geometry;
      } else {
        const selected = model.view.selectedIds;
        model.view.show(snapshot);
        model.view.selectBoxes(selected);
      }
    } else if (operation !== 'array-values') {
      await refreshWindowSnapshots(model, snapshot);
      if (selection || priorSelection) model.view.selectBoxes(selection ?? priorSelection);
      if (priorCord) {
        const cord = snapshot.cords.find(({ from, outlet, to, inlet }) =>
          from === priorCord.from && outlet === priorCord.outlet && to === priorCord.to && inlet === priorCord.inlet);
        if (cord) model.view.selectCord(cord);
      }
      if (fontEditor?.model.view) fontEditor.form.elements.fontSize.value = fontEditor.model.view.snapshot.fontSize;
      reportCanvas(snapshot);
    }
    return true;
  } catch (error) {
    if (model.view.snapshot) model.view.show(model.view.snapshot);
    throw error;
  } finally {
    busy = false;
  }
}

function flushWindowBounds() {
  boundsTask ??= saveWindowBounds().finally(() => { boundsTask = undefined; });
  return boundsTask;
}

async function saveWindowBounds() {
  for (const model of patchWindows.values()) {
    if (!current || busy) return;
    if (!model.pendingBounds) continue;
    const bounds = model.pendingBounds;
    model.pendingBounds = undefined;
    const { x, y, width, height } = model.view.snapshot.geometry;
    const previous = [x, y, width, height];
    if (bounds.some((value, index) => value !== previous[index])) {
      await editPatch('window-bounds', bounds, model);
    }
  }
}

async function openBoxEditor(object) {
  const dialog = byId('box-editor');
  if (!view.edit || busy || dialog.open || !object?.config) return;
  const model = activeWindow, snapshot = view.snapshot;
  const text = sourceText(await audio.command('readFile', object.config));
  if (activeWindow !== model || view.snapshot !== snapshot || !view.edit || dialog.open) return;
  boxEditor = { object, model };
  const input = byId('box-editor-text');
  const error = byId('box-editor-error');
  byId('box-editor-label').textContent = object.config;
  input.rows = 12;
  input.value = text;
  error.hidden = true;
  dialog.showModal();
  input.focus();
}

async function saveBoxEditor() {
  if (!boxEditor || busy) return;
  const { object, model } = boxEditor;
  const input = byId('box-editor-text');
  const error = byId('box-editor-error');
  const submit = byId('box-editor-apply');
  const cancel = byId('box-editor-cancel');
  submit.disabled = cancel.disabled = true;
  try {
    busy = true;
    await audio.command('applyConfig', object.config, input.value);
    files.set(object.config, input.value);
    report(`Updated ${object.config}`);
    byId('box-editor').close();
    model.view.elements.get(object.id)?.focus();
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
    input.focus();
  } finally {
    busy = false;
    submit.disabled = cancel.disabled = false;
  }
}

function showCanvasFields(editor) {
  const { form, legacy } = editor;
  const { graph, hideLabel, xUnit, yUnit, width, height, marginX, marginY } = form.elements;
  form.querySelector('.canvas-units').disabled = graph.checked;
  form.querySelector('.canvas-range').disabled = !graph.checked;
  hideLabel.disabled = !graph.checked || legacy;
  marginX.disabled = marginY.disabled = legacy;
  if (graph.checked) {
    if (Number(width.value) === 0 && width.value.trim()) {
      width.value = 85;
      marginX.value = legacy ? 0 : 100;
    }
    if (Number(height.value) === 0 && height.value.trim()) {
      height.value = 60;
      marginY.value = legacy ? 0 : 100;
    }
  } else {
    if (Number(xUnit.value) === 0 && xUnit.value.trim()) xUnit.value = 1;
    if (Number(yUnit.value) === 0 && yUnit.value.trim()) yUnit.value = 1;
  }
}

async function openCanvasEditor(request) {
  if (!current || busy) return;
  if (sourceView) setView(false);
  if (request) focusPatchWindow(request.model);
  const model = activeWindow, snapshot = view.snapshot;
  const selected = snapshot.nodes[view.selected];
  const path = request?.path ?? (selected?.subpatch ? [selected.id] : []);
  const location = patchTrail(model, path);
  if (!location) return;
  const key = location.trail.join('/');
  const existing = canvasEditors.get(key);
  if (existing) {
    raiseWindow(existing.shell);
    existing.shell.focus({ preventScroll: true });
    await showArrayEditors(existing);
    return;
  }
  const properties = await audio.command('canvasProperties', [...canvasIndices(), ...path]);
  if (activeWindow !== model || snapshot !== view.snapshot || canvasEditors.has(key)) return;
  const shell = byId('canvas-editor').content.firstElementChild.cloneNode(true);
  const form = shell.querySelector('form');
  const graph = properties.mode !== 'canvas';
  const display = graph
    ? { ...properties, xUnit: 0, yUnit: 0 }
    : { ...properties, x1: 0, y1: -1, x2: 1, y2: 1 };
  form.elements.graph.checked = graph;
  for (const input of form.querySelectorAll('input[name]')) {
    if (input.name === 'hideLabel') input.checked = properties.hideLabel;
    if (input.type !== 'checkbox') input.value = display[input.name];
  }
  const editor = {
    key, trail: location.trail, path, model, selected: view.selected, shell, form,
    legacy: properties.mode === 'legacy',
  };
  canvasEditors.set(key, editor);
  showCanvasFields(editor);
  form.elements.graph.addEventListener('change', () => showCanvasFields(editor));
  attachPropertyWindow(editor, (close) => saveCanvasEditor(editor, close), () => closeCanvasEditor(editor, true));
  await showArrayEditors(editor);
}

function attachPropertyWindow(editor, apply, cancel) {
  const { shell, form, model } = editor;
  const save = (close) => run(async () => {
    if (busy) return;
    const error = shell.querySelector('.dialog-error');
    error.hidden = true;
    const buttons = [...shell.querySelectorAll('[data-cancel], [data-apply], button[type=submit]')];
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await apply(close);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
      keepWindowVisible(shell);
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  });
  shell.querySelectorAll('[data-cancel]').forEach((button) => button.addEventListener('click', cancel));
  form.querySelector('[data-apply]')?.addEventListener('click', () => save(false));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    save(true);
  });
  shell.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) cancel();
    } else if (event.key === 'Enter' && event.target === shell) {
      event.preventDefault();
      save(true);
    }
  });
  shell.tabIndex = -1;
  desktop.append(shell);
  centerWindow(shell, model.shell);
  enableWindowControls(shell, () => raiseWindow(shell));
  raiseWindow(shell);
  shell.focus({ preventScroll: true });
}

function propertyNumber(input) {
  const value = parsePdNumber(input.value);
  if (!Number.isFinite(value)) {
    input.focus();
    throw new Error('Enter a finite number.');
  }
  return value;
}

function closeFontEditor() {
  const editor = fontEditor;
  if (!editor) return;
  fontEditor = undefined;
  editor.shell.remove();
  if (frontWindow === editor.shell) raiseWindow(editor.model.shell);
}

async function openFontEditor() {
  if (fontEditor) {
    raiseWindow(fontEditor.shell);
    fontEditor.shell.focus({ preventScroll: true });
    return;
  }
  const consoleFont = frontWindow === consoleWindow;
  const model = consoleFont ? { shell: consoleWindow } : activeWindow;
  if (!consoleFont && (busy || !model.view.snapshot || !await model.view.commitText() ||
      model !== activeWindow || fontEditor)) return;
  const shell = byId('font-editor').content.firstElementChild.cloneNode(true);
  const form = shell.querySelector('form');
  const sizes = [8, 10, 12, 16, 24, 36];
  const sizeGroup = form.querySelector('.font-sizes');
  const initial = consoleFont ? consoleFontSize : model.view.snapshot.fontSize;
  const editor = fontEditor = { model, form, shell };
  for (const size of sizes) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'fontSize';
    input.value = size;
    input.checked = size === initial;
    label.append(input, String(size));
    sizeGroup.append(label);
  }
  form.querySelector('.font-stretch').disabled = consoleFont;
  form.addEventListener('change', (event) => {
    if (event.target.name !== 'fontSize') return;
    const size = Number(event.target.value);
    if (consoleFont) {
      consoleFontSize = size;
      log.style.fontSize = `${Math.round(size * 4 / 3)}px`;
      log.style.lineHeight = `${Math.round(size * 5 / 3)}px`;
    } else {
      run(async () => {
        if (!await editPatch('font', [size, 0, 1], model) && fontEditor === editor) {
          form.elements.fontSize.value = model.view.snapshot.fontSize;
        }
      });
    }
  });
  shell.addEventListener('keydown', (event) => {
    if (event.target.matches('input') || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const current = sizes.indexOf(Number(form.elements.fontSize.value));
    const next = Math.max(0, Math.min(sizes.length - 1, current + (event.key === 'ArrowUp' ? -1 : 1)));
    form.elements.fontSize[next].click();
  });
  attachPropertyWindow(editor, async (close) => {
    if (close) closeFontEditor();
    else {
      const size = Number(form.elements.fontSize.value);
      const stretch = form.elements.stretch.value.trim() ? propertyNumber(form.elements.stretch) : 100;
      if (!Number.isSafeInteger(stretch)) throw new Error('Enter a whole percentage.');
      if (!consoleFont && stretch !== 100) await editPatch('font', [size, stretch, Number(form.elements.axis.value)], model);
    }
  }, closeFontEditor);
  form.querySelector('[type="submit"]').focus({ preventScroll: true });
}

async function showNewArrayEditor(model) {
  const open = newArrayEditors.get(model);
  if (open) {
    raiseWindow(open);
    return;
  }
  const generation = session;
  const name = await audio.command('nextArrayName', model.path);
  if (newArrayEditors.has(model) || session !== generation || patchWindows.get(model.key) !== model) return;
  const shell = byId('array-editor').content.firstElementChild.cloneNode(true);
  const form = shell.querySelector('form');
  shell.classList.add('new-array');
  form.querySelector('.array-options').hidden = true;
  form.querySelector('.array-target').hidden = false;
  form.querySelector('[data-apply]').remove();
  const nameInput = form.elements.namedItem('name');
  const lengthInput = form.elements.namedItem('length');
  nameInput.value = name;
  lengthInput.value = 100;
  form.elements.style.value = '0';
  form.elements.saveContents.checked = true;
  newArrayEditors.set(model, shell);
  attachPropertyWindow({ shell, form, model }, async () => {
    const length = propertyNumber(lengthInput);
    if (!nameInput.value) {
      nameInput.focus();
      throw new Error('Enter an array name.');
    }
    if (!Number.isInteger(length) || length < 1 || length > 536870911 || Math.fround(length) !== length) {
      lengthInput.focus();
      throw new Error('Enter a positive whole Pd array size.');
    }
    const settings = {
      name: nameInput.value, length, style: Number(form.elements.style.value),
      saveContents: form.elements.saveContents.checked, lastGraph: form.elements.lastGraph.value === '1',
    };
    if (sourceView) setView(false);
    focusPatchWindow(model);
    if (!model.view.edit) setEditing(true);
    if (settings.lastGraph && model.view.snapshot.nodes.some(({ panel }) => panel)) {
      if (await editPatch('create-array', [0, 0, settings], model)) closeNewArrayEditor(model);
    } else {
      closeNewArrayEditor(model);
      model.view.beginNew('graph', settings);
    }
  }, () => closeNewArrayEditor(model));
}

function closeNewArrayEditor(model) {
  const shell = newArrayEditors.get(model);
  if (!shell) return;
  newArrayEditors.delete(model);
  shell.remove();
  if (frontWindow === shell) focusPatchWindow(model, true);
}

async function saveCanvasEditor(editor, close) {
  const { path, model, form, legacy } = editor;
  const graph = form.elements.graph.checked;
  const settings = { mode: graph ? (legacy ? 'legacy' : 'graph') : 'canvas' };
  for (const input of form.querySelectorAll('input[name]:enabled')) {
    if (input.name === 'graph') continue;
    settings[input.name] = input.type === 'checkbox' ? input.checked : propertyNumber(input);
  }
  if (!await editPatch('canvas-properties', [path.length ? path : null, settings, editor.trail.at(-1)], model)) return;
  editor.legacy = graph && legacy;
  if (close) closeCanvasEditor(editor, true);
  else showCanvasFields(editor);
}

function closeCanvasEditor(editor, restoreFocus = false) {
  const { key, shell, model, selected } = editor;
  if (!canvasEditors.delete(key)) return;
  shell.remove();
  if (restoreFocus && patchWindows.has(model.key)) {
    focusPatchWindow(model, true);
    model.view.elements.get(selected)?.focus({ preventScroll: true });
  } else if (frontWindow === shell) {
    raiseWindow(activeWindow.shell);
  }
}

async function showArrayEditors(owner) {
  const { model, path } = owner;
  const absolute = [...model.path, ...path];
  const snapshot = path.length ? await audio.command('snapshot', absolute) : model.view.snapshot;
  const arrays = snapshot.nodes.filter(({ arrayId }) => arrayId !== undefined);
  const descriptions = await Promise.all(arrays.map(({ id, arrayId }) =>
    audio.command('arrayProperties', absolute, id, 0, 0, arrayId)));
  if (canvasEditors.get(owner.key) !== owner || owner.path !== path) return;
  for (const [i, node] of arrays.entries()) {
    const key = `${owner.key}/array:${node.arrayId}`;
    let array = arrayWindows.get(key);
    if (!array) {
      array = { key, model, path, trail: owner.trail, index: node.id, id: node.arrayId,
        onlyMember: snapshot.nodes.length === 1 };
      arrayWindows.set(key, array);
    }
    if (array.editor) {
      raiseWindow(array.editor.shell);
      continue;
    }
    const shell = byId('array-editor').content.firstElementChild.cloneNode(true);
    const form = shell.querySelector('form');
    const properties = descriptions[i];
    array.properties = properties;
    form.elements.namedItem('name').value = properties.name;
    form.elements.namedItem('length').value = properties.length;
    form.elements.style.value = properties.style;
    form.elements.saveContents.checked = properties.saveContents;
    const editor = array.editor = { shell, form, model };
    form.querySelector('[data-list]').addEventListener('click', () => {
      if (!busy) openArrayList(array);
    });
    attachPropertyWindow(editor, (close) => saveArrayEditor(array, close), () => closeArrayEditor(array));
  }
}

async function saveArrayEditor(array, close) {
  const { editor, model, path, index, properties } = array;
  const { style, saveContents, remove } = editor.form.elements;
  const settings = {
    name: editor.form.elements.namedItem('name').value,
    length: propertyNumber(editor.form.elements.namedItem('length')),
    style: Number(style.value),
    saveContents: saveContents.checked,
    remove: remove.checked,
  };
  if (!await editPatch('array-properties', [path, index, settings, array.id], model) || settings.remove) return;
  array.properties = settings;
  if (settings.name !== properties.name) closeArrayList(array);
  else await array.list?.reload();
  if (array.onlyMember && (settings.length !== properties.length || settings.style !== properties.style)) {
    const canvas = canvasEditors.get(array.trail.join('/'));
    if (canvas) closeCanvasEditor(canvas);
  }
  if (close) closeArrayEditor(array);
}

function closeArrayEditor(array) {
  const shell = array.editor?.shell;
  array.editor = undefined;
  shell?.remove();
  if (frontWindow === shell) raiseWindow(array.list?.shell ?? array.model.shell);
  if (!array.list) arrayWindows.delete(array.key);
}

function openArrayList(array) {
  if (array.list) {
    raiseWindow(array.list.shell);
    array.list.shell.focus({ preventScroll: true });
    return;
  }
  const shell = byId('array-list').content.firstElementChild.cloneNode(true);
  shell.tabIndex = -1;
  desktop.append(shell);
  centerWindow(shell, array.model.shell);
  enableWindowControls(shell, () => raiseWindow(shell));
  raiseWindow(shell);
  shell.focus({ preventScroll: true });
  const controls = bindArrayList(shell, {
    read: (page) => audio.command('arrayProperties', [...array.model.path, ...array.path],
      array.index, page * arrayPageSize, arrayPageSize, array.id),
    write: (offset, values) => editPatch('array-values', [array.path, array.index, offset, values, array.id], array.model),
    close: () => closeArrayList(array),
  });
  array.list = { shell, ...controls };
}

function closeArrayList(array) {
  const shell = array.list?.shell;
  array.list = undefined;
  shell?.remove();
  if (frontWindow === shell) raiseWindow(array.editor?.shell ?? array.model.shell);
  if (!array.editor) arrayWindows.delete(array.key);
}

function closeArrayWindows(array) {
  closeArrayList(array);
  closeArrayEditor(array);
}

function sourceText(data) {
  return typeof data === 'string' ? data : new TextDecoder().decode(data);
}

function workflowMetadata(path, project) {
  try {
    return JSON.parse(sourceText(project.get(path)));
  } catch {
    return undefined;
  }
}

function projectDirectory(path) {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

function workflowManifest(entry, project) {
  if (!entry) return;
  const path = entry.replace(/\.pd$/, '.pd-flow.json');
  const runtime = workflowMetadata(path, project);
  if (runtime?.format === 'pd-flow/v1') return { path, runtime, compiled: false };
}

function workflowDefinition(entry, project) {
  if (!dataLibraryEnabled || !entry) return;
  for (const path of workflowDescriptorPaths(project)) {
    const descriptor = workflowMetadata(path, project);
    if (descriptor?.format === 'pd-workflow-project/v1' && projectDirectory(path) + descriptor.entry === entry) {
      if (descriptor.runtimeSource === 'pd') {
        const patch = nativeDescriptorOptions(descriptor, projectDirectory(path));
        return { path: entry, compiled: false, patch, embedded: true };
      }
      return { path, runtime: descriptor.runtime, compiled: true };
    }
  }
  const companion = entry.replace(/\.pd$/, pdWorkflowContractSuffix);
  if (project.has(companion)) {
    const patch = parsePdWorkflowContract(sourceText(project.get(companion)));
    return { path: entry, runtime: patch.runtime, compiled: false, patch };
  }
  const manifest = workflowManifest(entry, project);
  if (manifest) return manifest;
  if (project.has(entry) && hasPdWorkflow(project.get(entry))) {
    return { path: entry, compiled: false, patch: {}, embedded: true };
  }
}

function projectList() {
  const patches = [...files.keys()].filter((path) => path.endsWith('.pd')).sort();
  const list = byId('project-list');
  list.replaceChildren();
  byId('project-files').hidden = Boolean(openedExample) || patches.length < 2;
  for (const entry of patches) {
    if (entry === current) continue;
    const button = document.createElement('button');
    button.textContent = entry;
    button.title = entry;
    button.className = 'project-entry';
    button.addEventListener('click', () => run(() => open(entry, files)));
    list.append(button);
  }
}

async function open(entry, project, example, keepView = false, checks) {
  if (busy || !await commitOpenText()) return;
  if (busy) return;
  busy = true;
  try {
    let workflowFailure;
    const definition = workflowDefinition(entry, project);
    const companion = dataLibraryEnabled ? workflowMetadata(runtimeInputsPath(entry), project) : undefined;
    const metadata = definition?.compiled ? definition.runtime :
      companion?.format === 'pd-flow-inputs/v1' ? companion : undefined;
    let flow;
    try {
      flow = definition?.patch ? await loadPdWorkflow(entry, (path) => project.get(path), definition.patch) :
        metadata && runtimeInterface(metadata);
    } catch (error) {
      if (!definition?.embedded) throw error;
      workflowFailure = error;
    }
    report(`Opening ${entry}…`);
    const snapshot = await audio.command('open', entry, project, checks);
    clipboardContents = snapshot.clipboard;
    session++;
    lastFind = undefined;
    byId('find-again').disabled = true;
    rootWindow.pendingBounds = undefined;
    byId('box-editor').close();
    if (fontEditor?.model === rootWindow) closeFontEditor();
    closeNewArrayEditor(rootWindow);
    for (const editor of canvasEditors.values()) closeCanvasEditor(editor);
    for (const array of arrayWindows.values()) closeArrayWindows(array);
    focusPatchWindow(rootWindow);
    for (const model of patchWindows.values()) {
      if (model !== rootWindow) closePatchWindow(model);
    }
    current = entry;
    savedPatchFile = undefined;
    companionDrafts.clear();
    currentWorkflow = flow;
    currentRuntime = definition?.patch ? flow?.runtimeSpec : metadata;
    manifestTest?.abort();
    workflowDrafts.clear();
    workflowFileRows.clear();
    byId('workflow-file-inputs').replaceChildren();
    byId('run-workflow').hidden = !flow || !(hasDefaultOperation(flow) || flow.operations.size);
    byId('workflow-dialog').close();
    dataResultsDialog.close();
    closeNativeTest();
    setWorkflowReport(undefined);
    openedExample = example;
    files = project;
    updateCompanionFiles();
    updateWorkflowTestMenu();
    source.value = sourceText(project.get(entry));
    rootWindow.shell.hidden = false;
    titlePatchWindow(rootWindow, entry);
    if (findTarget === rootWindow) updateFindLabel();
    setEditing(false);
    setView(keepView && sourceView);
    setWindowGeometry(rootWindow.shell, snapshot.geometry);
    rootWindow.view.pointer = undefined;
    rootWindow.view.show(snapshot);
    rootWindow.graph.scrollTo(0, 0);
    listPatchWindows();
    reportCanvas(snapshot);
    projectList();
    if (byId('assets').open) await listAssets();
    for (const button of document.querySelectorAll('.example')) {
      button.setAttribute('aria-pressed', String(button.dataset.example === openedExample));
    }
    if (workflowFailure) {
      print(`${workflowFailure.message}\n`, 1);
      report('Check source for the workflow error.');
    }
  } finally {
    busy = false;
  }
  await refreshValues();
  return true;
}

const workflowSelect = byId('workflow-operation');
const workflowValues = byId('workflow-values');
const workflowInputFields = byId('workflow-input-fields');
const workflowJsonFields = byId('workflow-json-fields');
const workflowInputMode = byId('workflow-input-mode');
const scalarInputTypes = new Set(['number', 'integer', 'string', 'boolean']);
const workflowTestButton = byId('test-workflow');
const workflowLocate = byId('workflow-locate');
const workflowDialog = byId('workflow-dialog');
const workflowCancel = byId('workflow-cancel');
const workflowFresh = byId('workflow-fresh');
const workflowReportButton = byId('workflow-report');
const workflowReportDialog = byId('workflow-report-dialog');
const workflowReportText = byId('workflow-report-text');
const workflowReportStatus = byId('workflow-report-status');
const nativeTestDialog = byId('native-test-dialog');
const nativeTestSubmit = byId('native-test-submit');
const nativeTestStatus = byId('native-test-status');
const nativeTestError = byId('native-test-error');
let nativeTest;
const dataResultsDialog = byId('data-results-dialog');
const dataResultsText = byId('data-results-text');
const dataResultsStatus = byId('data-results-status');
const workflowManifestButton = byId('workflow-manifest');
const workflowManifestDialog = byId('workflow-manifest-dialog');
const workflowManifestText = byId('workflow-manifest-text');
const workflowManifestStatus = byId('workflow-manifest-status');
let freshWorkflowRun, freshErrorLocation, draftRun;

function dialogWorkflow() {
  return draftRun?.workflow ?? currentWorkflow;
}

function setWorkflowReport(result) {
  workflowReportText.value = result ? JSON.stringify(result, null, 2) : '';
  workflowReportButton.hidden = !result;
}

workflowReportButton.addEventListener('click', () => {
  workflowReportStatus.hidden = true;
  workflowReportDialog.showModal();
});
function bindCopyButton(button, field, status, label) {
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = `${label} copied.`;
    } catch {
      field.focus();
      field.select();
      status.textContent = `${label} selected. Use your browser’s Copy command.`;
    }
    status.hidden = false;
  });
}

bindCopyButton(byId('workflow-report-copy'), workflowReportText, workflowReportStatus, 'Report');
bindCopyButton(byId('workflow-manifest-copy'), workflowManifestText, workflowManifestStatus, 'Manifest');
bindCopyButton(byId('data-results-copy'), dataResultsText, dataResultsStatus, 'Results');

async function refreshDataResults() {
  const results = await audio.command('dataResults');
  dataResultsText.value = JSON.stringify(results, null, 2);
  const empty = Object.keys(results).length === 0;
  dataResultsStatus.textContent = empty ? 'No data/return values yet.' : '';
  dataResultsStatus.hidden = !empty;
}

byId('data-results').addEventListener('click', () => run(async () => {
  if (!current || busy) return;
  const generation = session;
  await refreshDataResults();
  if (generation === session) dataResultsDialog.showModal();
}));
byId('data-results-refresh').addEventListener('click', () => run(refreshDataResults));
workflowManifestButton.addEventListener('click', () => {
  const manifest = workflowManifest(current, files);
  if (!manifest) return;
  workflowManifestText.value = sourceText(files.get(manifest.path));
  byId('workflow-manifest-path').textContent = manifest.path;
  workflowManifestStatus.hidden = true;
  workflowManifestDialog.showModal();
});

function currentTestSource() {
  const definition = workflowDefinition(current, files);
  if (definition?.embedded) return currentWorkflow?.cases.length ? definition : undefined;
  if (Array.isArray(definition?.runtime?.cases) && definition.runtime.cases.length) return definition;
}

function updateWorkflowTestMenu() {
  const testing = manifestTest && !manifestTest.signal.aborted;
  workflowTestButton.hidden = !currentTestSource();
  workflowTestButton.textContent = testing ? 'Stop workflow tests' : 'Test open workflow';
  workflowManifestButton.hidden = !workflowManifest(current, files);
}

function showTestReport(entry, result, { draft = false } = {}) {
  setWorkflowReport({ kind: 'test', patch: entry, ...(draft && { draft }), ...result });
  print(`\n${draft ? 'Draft tests' : 'Tests'} for ${entry}\n`);
  for (const { name, ok, failures } of result.cases) {
    if (ok) print(`PASS ${name}\n`);
    for (const { step, kind, output, index, expected, actual, message, difference, metric } of failures) {
      const where = step === undefined ? name : `${name}, step ${step}`;
      const subject = kind === 'event' || kind === 'trace' ? `${kind} ${index}` :
        kind === 'expected-error' ? 'expected error' : kind === 'file-hash' ? `SHA-256 for ${output}` :
        kind === 'audio' ? `audio ${metric}` : output;
      const detail = ['mismatch', 'event', 'trace', 'expected-error', 'file-hash', 'audio'].includes(kind) ?
        ` (${subject})\n  Expected: ${JSON.stringify(expected)}\n  Received: ${JSON.stringify(actual)}` : `: ${message}`;
      const location = difference ? `\n  First difference: ${difference.pointer || '<root>'} (${difference.reason})` : '';
      print(`FAIL ${where}${detail}${location}\n`, 1);
    }
  }
  report(result.ok ? 'Workflow tests passed.' : 'Workflow tests failed.');
}

workflowTestButton.addEventListener('click', () => run(async () => {
  if (manifestTest && !manifestTest.signal.aborted) {
    manifestTest.abort();
    updateWorkflowTestMenu();
    report('Workflow tests stopped.');
    return;
  }
  const definition = currentTestSource();
  const generation = session;
  if (!definition || busy || !await commitOpenText() || session !== generation || busy) return;
  const { path, patch } = definition;
  const entry = current;
  const controller = new AbortController();
  manifestTest = controller;
  updateWorkflowTestMenu();
  report(`Testing ${path}…`);
  try {
    let patchFiles;
    busy = true;
    try {
      patchFiles = await audio.command('snapshotFiles');
    } finally {
      busy = false;
    }
    const result = await testWorkflowWorker(path, undefined, { entry, patch, patchFiles, signal: controller.signal });
    if (controller.signal.aborted) return;
    showTestReport(entry, result);
    showConsole(true);
  } catch (error) {
    if (!controller.signal.aborted) {
      setWorkflowReport({
        kind: 'test', patch: entry, ok: false, error: String(error?.message ?? error), ...workflowErrorDetails(error),
      });
      throw error;
    }
  } finally {
    if (manifestTest === controller) {
      manifestTest = undefined;
      updateWorkflowTestMenu();
    }
  }
}));

function closeNativeTest() {
  nativeTest?.abort();
  nativeTest = undefined;
  nativeTestSubmit.disabled = false;
  nativeTestStatus.hidden = true;
  nativeTestDialog.close();
}

async function refreshReceiverSuggestions() {
  const generation = session;
  const receivers = await audio.command('receivers');
  if (generation !== session || busy) return false;
  byId('live-receiver-options').replaceChildren(...receivers.map(({ name }) => new Option(name)));
  byId('test-receiver-options').replaceChildren(...receivers.filter(({ literal }) => literal).map(({ name }) => new Option(name)));
  return true;
}

byId('test-pd-patch').addEventListener('click', () => run(async () => {
  if (!current || busy || !await commitOpenText() || busy) return;
  if (!await refreshReceiverSuggestions()) return;
  nativeTestError.hidden = true;
  nativeTestDialog.showModal();
}));
byId('native-test-cancel').addEventListener('click', closeNativeTest);
nativeTestDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeNativeTest();
});
byId('native-test-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!current || busy || nativeTest) return;
  const entry = current;
  const controller = new AbortController();
  nativeTest = controller;
  nativeTestSubmit.disabled = true;
  nativeTestError.hidden = true;
  nativeTestStatus.textContent = 'Running Pd test…';
  nativeTestStatus.hidden = false;
  const timeout = setTimeout(() => controller.abort(new Error('Pd test timed out.')), 10000);
  try {
    const trigger = byId('native-test-trigger').value;
    if (!isPdReceiverName(trigger)) throw new Error('Enter a Pd trigger receiver.');
    const outputs = byId('native-test-outputs').value.split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
    const ticks = byId('native-test-ticks').valueAsNumber;
    const expect = parseJson(byId('native-test-values').value);
    const runtime = nativeTestRuntime({ trigger, outputs, ticks, freshOutputs: true }, expect, 'Pd patch expectations');
    const patchFiles = await audio.command('snapshotFiles');
    const result = await testWorkflowWorker(entry, undefined, { patch: { runtime }, patchFiles, signal: controller.signal });
    if (nativeTest !== controller) return;
    showTestReport(entry, result);
    closeNativeTest();
    workflowReportStatus.hidden = true;
    workflowReportDialog.showModal();
  } catch (error) {
    if (nativeTest === controller) {
      nativeTestError.textContent = error.message;
      nativeTestError.hidden = false;
    }
  } finally {
    clearTimeout(timeout);
    if (nativeTest === controller) {
      nativeTest = undefined;
      nativeTestStatus.hidden = true;
      nativeTestSubmit.disabled = false;
    }
  }
});

function workflowFieldMode(showJson) {
  workflowJsonFields.hidden = !showJson;
  workflowInputFields.hidden = showJson || !workflowInputFields.childElementCount;
  for (const control of workflowInputFields.querySelectorAll('input, select')) control.disabled = showJson;
  workflowInputMode.textContent = showJson ? 'Use input fields' : 'Edit JSON or run steps';
}

function buildWorkflowFields(inputs) {
  let values;
  try {
    values = JSON.parse(workflowValues.value);
  } catch {
    return false;
  }
  if (!isRecord(values)) return false;
  const inputTypes = new Map(inputs.map(({ name, type }) => [name, type === 'integer' ? 'number' : type]));
  if (Object.entries(values).some(([name, value]) => inputTypes.get(name) !== typeof value)) return false;

  workflowInputFields.replaceChildren(...inputs.map(({ name, type }) => {
    const label = document.createElement('label');
    const numeric = type === 'number' || type === 'integer';
    const control = document.createElement(type === 'boolean' ? 'select' : 'input');
    if (type === 'boolean') {
      control.add(new Option('Choose…', ''));
      control.add(new Option('True', 'true'));
      control.add(new Option('False', 'false'));
    } else {
      control.type = numeric ? 'number' : 'text';
      if (numeric) control.step = 'any';
    }
    control.value = Object.hasOwn(values, name) ? String(values[name]) : '';
    control.addEventListener('input', () => {
      if (control.value === '' && type !== 'string') delete values[name];
      else values[name] = numeric ? control.valueAsNumber : type === 'boolean' ? control.value === 'true' : control.value;
      workflowValues.value = JSON.stringify(values, null, 2);
    });
    label.append(name, control);
    return label;
  }));
  return true;
}

function showWorkflowInputs() {
  const name = workflowSelect.value || undefined;
  const operation = workflowOperation(dialogWorkflow(), name);
  const defaults = operation.runtimeInputs.filter((input) => Object.hasOwn(input, 'default'));
  workflowValues.value = (draftRun?.values ?? workflowDrafts).get(name) ??
    JSON.stringify(Object.fromEntries(defaults.map(({ name, default: value }) => [name, value])), null, 2);
  const supportsFields = operation.runtimeInputs.every(({ type }) => scalarInputTypes.has(type));
  workflowInputMode.hidden = !supportsFields;
  workflowFieldMode(!supportsFields || !buildWorkflowFields(operation.runtimeInputs));
  byId('workflow-error').hidden = true;
  workflowLocate.hidden = true;
  freshErrorLocation = undefined;
  showWorkflowFiles(name, operation.runtimeFiles);
  updateWorkflowControls();
}

function showWorkflowFiles(operation, paths) {
  const rows = draftRun?.fileRows ?? workflowFileRows;
  if (!rows.has(operation)) {
    rows.set(operation, paths.map((path) => {
      const row = document.createElement('div');
      row.className = 'workflow-file';
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'file';
      input.name = path;
      label.append(path, input);
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.textContent = 'Clear';
      clear.setAttribute('aria-label', `Clear ${path}`);
      clear.hidden = true;
      input.addEventListener('change', () => { clear.hidden = input.files.length === 0; });
      clear.addEventListener('click', () => {
        input.value = '';
        clear.hidden = true;
        input.focus();
      });
      row.append(label, clear);
      return row;
    }));
  }
  byId('workflow-file-inputs').replaceChildren(...rows.get(operation));
}

async function readWorkflowAttachments() {
  const attachments = Array.from(byId('workflow-file-inputs').querySelectorAll('input'), (input) =>
    [input.name, input.files[0]]).filter(([, file]) => file);
  if (!attachments.length) return;
  return new Map(await Promise.all(attachments.map(async ([path, file]) => [path, new Uint8Array(await file.arrayBuffer())])));
}

byId('run-workflow').addEventListener('click', () => {
  if (!currentWorkflow || busy) return;
  draftRun = undefined;
  showWorkflowDialog();
});

function showWorkflowDialog() {
  const workflow = dialogWorkflow();
  const { operations, sampleRate, audioChannels } = workflow;
  byId('workflow-title').textContent = draftRun ? 'Run draft' : 'Run workflow';
  const differentRate = sampleRate !== undefined && sampleRate !== context.sampleRate;
  const differentChannels = audioChannels !== undefined &&
    (audioChannels.inputs !== audio.channels.inputChannels || audioChannels.outputs !== audio.channels.outputChannels);
  const requiresFresh = Boolean(draftRun) || differentRate || differentChannels;
  if (requiresFresh || workflowFresh.disabled) workflowFresh.checked = requiresFresh;
  workflowFresh.disabled = requiresFresh;
  const rateLabel = differentRate ? ` at ${sampleRate} Hz` : '';
  const channelLabel = differentChannels ? ` (${audioChannels.inputs} in, ${audioChannels.outputs} out)` : '';
  byId('workflow-fresh-label').textContent = `Run in a fresh worker${rateLabel}${channelLabel}`;
  workflowSelect.replaceChildren();
  if (!operations.size || hasDefaultOperation(workflow)) workflowSelect.add(new Option('Default', ''));
  for (const name of operations.keys()) workflowSelect.add(new Option(name, name));
  showWorkflowInputs();
  workflowDialog.showModal();
}

workflowDialog.addEventListener('close', () => {
  if (!workflowDialog.open) draftRun = undefined;
});
workflowSelect.addEventListener('change', showWorkflowInputs);
workflowFresh.addEventListener('change', updateWorkflowControls);
workflowValues.addEventListener('input', updateWorkflowControls);
workflowInputMode.addEventListener('click', () => {
  const operation = workflowOperation(dialogWorkflow(), workflowSelect.value || undefined);
  if (workflowJsonFields.hidden) {
    workflowFieldMode(true);
    workflowValues.focus();
  } else {
    if (!buildWorkflowFields(operation.runtimeInputs)) {
      const error = byId('workflow-error');
      error.textContent = 'Use one JSON object with the declared input names and types to switch to input fields.';
      error.hidden = false;
      return;
    }
    workflowFieldMode(false);
    workflowInputFields.querySelector('input, select')?.focus();
  }
  byId('workflow-error').hidden = true;
  updateWorkflowControls();
});

function updateWorkflowControls() {
  const workflow = dialogWorkflow();
  if (!workflow) return;
  const sequence = workflowValues.value.trimStart().startsWith('[');
  const operation = workflowOperation(workflow, workflowSelect.value || undefined);
  const operations = [workflow, ...workflow.operations.values()];
  const hasOutputs = sequence ? operations.some(({ outputs }) => outputs.length) : operation.outputs.length > 0;
  const hasAudio = (sequence ? operations.some(({ ticks }) => ticks > 0) : operation.ticks > 0) &&
    (workflow.audioChannels?.outputs ?? audio.channels.outputChannels) > 0;
  byId('workflow-operation-label').hidden = sequence || !workflow.operations.size;
  byId('workflow-files').hidden = sequence || !operation.runtimeFiles.length;
  byId('workflow-output-option').hidden = !workflowFresh.checked || !hasOutputs;
  byId('workflow-audio-option').hidden = !workflowFresh.checked || !hasAudio;
}

function readProjectWorkflowSteps(steps, snapshot, workflow) {
  validateWorkflowSteps(steps);
  const base = projectDirectory(current);
  return steps.map((step, index) => {
    if (step.files === undefined) return step;
    try {
      if (!isRecord(step.files)) throw new Error('Workflow files need an object mapping input paths to project filenames.');
      const { runtimeFiles } = workflowOperation(workflow, step.operation);
      const files = new Map(Object.entries(step.files).map(([path, name]) => {
        if (!runtimeFiles.includes(path)) throw new Error(`Undeclared workflow file input: ${path}.`);
        const file = base + relativeFlowPath(name);
        if (!snapshot.has(file)) throw new Error(`Missing project file ${file}.`);
        return [path, snapshot.get(file)];
      }));
      return { ...step, files };
    } catch (error) {
      throw workflowStepError(index, step.operation, error);
    }
  });
}

async function runFreshWorkflow(values, operation, { observe, captureFiles, captureAudio, signal, attachments, observations, draft }) {
  const definition = draft ? draft.definition : workflowDefinition(current, files);
  const patchFiles = draft?.files ?? await audio.command('snapshotFiles');
  const steps = Array.isArray(values) ? readProjectWorkflowSteps(values, patchFiles, draft?.workflow ?? currentWorkflow) : undefined;
  const workflow = await openWorkflowWorker(definition?.path ?? current, undefined, {
    entry: current, patchFiles, signal, observe, sampleRate: context.sampleRate, print,
    trace: observe ? (event) => observations.traces.push(event) : undefined,
    onEvent: observe ? (event) => observations.events.push(event) : undefined,
    patch: definition ? definition.patch : { runtime: currentRuntime },
  });
  try {
    return steps ? await workflow.runSteps(steps, { captureFiles, captureAudio, annotateObservations: observe }) :
      await workflow.run(values, { operation, captureFiles, captureAudio, files: attachments });
  } finally {
    workflow.close();
  }
}

async function liveWorkflowLocation(entry, projectFiles, nativeLocation) {
  try {
    const definition = workflowDefinition(entry, projectFiles);
    if (!definition || definition.patch) return;
    const snapshot = await audio.command('source');
    const project = await loadWorkflowProject(definition.path, (path) => path === entry ? snapshot : projectFiles.get(path), entry);
    if (definition.compiled ? project.verifiedPatch : matchesCompiledPatch(project, snapshot)) {
      return workflowNodeLocation(project.checks, nativeLocation);
    }
  } catch {
    // A diagnostic still has its native location if the manifest cannot be resolved.
  }
}

byId('workflow-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const workflow = dialogWorkflow();
  const draft = draftRun;
  if (busy || !workflow) return;
  const generation = session;
  run(async () => {
    const fresh = workflowFresh.checked;
    const button = byId('workflow-run'), error = byId('workflow-error');
    button.disabled = true;
    workflowSelect.disabled = true;
    error.hidden = true;
    workflowLocate.hidden = true;
    freshErrorLocation = undefined;
    const observe = byId('workflow-observe').checked;
    const observations = observe ? { traces: [], events: [] } : {};
    const onObservation = ({ detail: { kind, event } }) =>
      (kind === 'Trace' ? observations.traces : observations.events).push(event);
    const selectedName = workflowSelect.value || undefined;
    let operationName = selectedName;
    let controller;
    try {
      const request = workflowValues.value;
      const values = JSON.parse(request);
      const sequence = Array.isArray(values);
      if (sequence) operationName = undefined;
      const operation = sequence ? undefined : workflowOperation(workflow, operationName);
      const messages = fresh || sequence ? undefined : workflowInputMessages(operation.runtimeInputs, values);
      const hasResults = sequence || operation.returns.length > 0 || operation.outputs.length > 0;
      updateWorkflowControls();
      if (!fresh) await context.resume();
      if (session !== generation || !await commitOpenText() || session !== generation || busy || !workflowDialog.open) return;
      busy = true;
      (draft?.values ?? workflowDrafts).set(selectedName, request);
      const captureFiles = !byId('workflow-output-option').hidden && byId('workflow-output-files').checked;
      const captureAudio = !byId('workflow-audio-option').hidden && byId('workflow-output-audio').checked;
      if (!fresh && observe) audio.addEventListener('workflow-observation', onObservation);
      try {
        if (fresh) {
          controller = freshWorkflowRun = new AbortController();
          workflowCancel.textContent = 'Stop';
          report('Running workflow in a fresh worker…');
        }
        const attachments = sequence ? undefined : await readWorkflowAttachments();
        if (!workflowDialog.open || controller?.signal.aborted) return;
        let outcome;
        if (fresh) outcome = await runFreshWorkflow(values, operationName, {
          observe, captureFiles, captureAudio, signal: controller.signal, attachments, observations, draft,
        });
        else if (sequence) {
          const snapshot = values.some((step) => step?.files !== undefined) ? await audio.command('snapshotFiles') : undefined;
          const steps = readProjectWorkflowSteps(values, snapshot, workflow);
          if (!workflowDialog.open) return;
          outcome = await audio.command('runWorkflowSteps', steps, currentRuntime, observe, { captureObservations: observe });
        } else {
          outcome = await audio.command('runWorkflow', messages, operation.trigger,
            { ...workflowCommandOptions(operation), observe, captureObservations: observe, files: attachments });
        }
        let result = outcome;
        if (captureFiles || captureAudio) {
          const outputFiles = workflowOutputFiles(sequence ? outcome : [outcome], { sequence, captureAudio });
          result = sequence ? outcome.map(({ result }) => result) : outcome.result;
          if (captureAudio && !captureFiles && !sequence) {
            downloadFile(current.replace(/\.pd$/, '-render.wav'), outputFiles.values().next().value, 'audio/wav');
          } else {
            downloadFile(current.replace(/\.pd$/, '-outputs.zip'), projectZip(outputFiles), 'application/zip');
          }
        }
        setWorkflowReport({ ok: true, patch: current, ...(draft && { draft: true }), operation: operationName, result, ...observations });
        workflowDialog.close();
        if (hasResults) print(JSON.stringify(result, null, 2) + '\n');
        if (observe || hasResults) showConsole(true);
        if (!fresh && byId('assets').open) await listAssets();
        report(hasResults ? 'Workflow results in Pd console.' : 'Workflow ran.');
      } finally {
        if (!fresh && observe) audio.removeEventListener('workflow-observation', onObservation);
        busy = false;
        freshWorkflowRun = undefined;
        workflowCancel.textContent = 'Cancel';
        if (observe && workflowDialog.open) showConsole(true);
      }
    } catch (failure) {
      if (session !== generation || controller?.signal.aborted) return;
      const details = workflowErrorDetails(failure);
      if (!fresh && details.nativeLocation) {
        const location = await liveWorkflowLocation(current, files, details.nativeLocation);
        if (session !== generation) return;
        if (location) details.location = location;
      }
      setWorkflowReport({
        ok: false, patch: current, ...(draft && { draft: true }), operation: operationName, error: String(failure?.message ?? failure),
        ...details, ...observations,
      });
      error.textContent = failure.message;
      error.hidden = false;
      workflowLocate.hidden = Boolean(draft) || !failure.nativeLocation;
      freshErrorLocation = fresh ? failure.nativeLocation : undefined;
      if (fresh) report('Workflow failed.');
    } finally {
      button.disabled = false;
      workflowSelect.disabled = false;
    }
  });
});
function cancelWorkflow() {
  if (freshWorkflowRun) {
    freshWorkflowRun.abort();
    report('Workflow stopped.');
  }
  workflowDialog.close();
}
workflowCancel.addEventListener('click', cancelWorkflow);
workflowDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  cancelWorkflow();
});
workflowLocate.addEventListener('click', () => runFind(async () => {
  const generation = session;
  const match = freshErrorLocation ?? await audio.command('findWorkflowError');
  if (session !== generation || !workflowDialog.open) return;
  workflowDialog.close();
  if (match && await showFindMatch(rootWindow, match)) return;
  report('The box that reported the workflow error could not be found.');
}));

async function commitOpenText() {
  for (const model of patchWindows.values()) {
    if (!await model.view.commitText()) return false;
  }
  return true;
}

async function example(name) {
  const read = async (path) => {
    const response = await fetch(`./examples/${path.split('/').map(encodeURIComponent).join('/')}`);
    if (!response.ok) throw new Error(`Could not load ${path}: HTTP ${response.status}.`);
    return response.arrayBuffer();
  };
  if (name.endsWith('.pd-flow.json')) {
    const { entry, files: project, checks, sources } = await loadWorkflowProject(name, read, name.replace(/\.pd-flow\.json$/, '.pd'));
    for (const [path, source] of sources) project.set(path, source);
    await open(entry, project, name, false, checks);
    return;
  }
  const entry = `${name}.pd`;
  const inputs = {
    'one-shot-sampler': ['sampler-hit.wav'],
    'loop-player': ['sampler-hit.wav'],
    'order-columns': ['order-column.pd', 'orders-with-duplicates.ndjson'],
    'customer-orders': ['customer-orders.ndjson', 'customers.ndjson'],
    'order-summary': ['orders-with-duplicates.ndjson'],
    'invoice-totals': ['invoice-lines.ndjson'],
    'order-routing': ['order-statuses.ndjson'],
    'payment-fields': ['payment-fields.ndjson'],
    'order-validation': ['order-validation.ndjson'],
    'product-ranking': ['product-ranking.ndjson'],
    'team-metrics': ['team-metrics.ndjson'],
    'stream-catalog': ['catalog-semicolon.csv'],
  }[name] ?? [];
  if (!dataLibraryEnabled) {
    const files = await Promise.all([entry, ...inputs].map(async (path) => [path, new Uint8Array(await read(path))]));
    return open(entry, new Map(files), name);
  }
  const { files: project } = await loadPdWorkflow(entry, read, { inputs });
  await open(entry, project, name);
}

async function importManifest(spec, project, folderFiles) {
  async function loadFile(path) {
    if (!project.has(path) && folderFiles?.has(path)) {
      project.set(path, new Uint8Array(await folderFiles.get(path).arrayBuffer()));
    }
    return project.get(path);
  }
  const { entry, files: generated, inputs, checks } = await loadFlow(spec, async (path) => {
    const contents = await loadFile(path);
    if (contents === undefined) throw new Error('File was not included in the import.');
    return sourceText(contents);
  }, spec.replace(/\.pd-flow\.json$/, '.pd'));
  const base = projectDirectory(spec);
  for (const input of inputs) {
    if (await loadFile(base + input) === undefined) throw new Error(`Missing workflow input: ${input}`);
  }
  for (const [path, contents] of generated) {
    if (project.has(path)) throw new Error(`Workflow conflicts with an imported file: ${path}`);
    project.set(path, contents);
  }
  return open(entry, project, undefined, false, checks);
}

async function importFiles(list) {
  if (!list.length) return;
  const [first] = list;
  const archive = list.length === 1 && !first.webkitRelativePath && /\.zip$/i.test(first.name);
  const project = archive ? await readProjectZip(first) : new Map(await Promise.all(Array.from(list, async (file) => [
    file.webkitRelativePath || file.name, new Uint8Array(await file.arrayBuffer()),
  ])));
  if (!dataLibraryEnabled) {
    const patches = [...project.keys()].filter((path) => path.endsWith('.pd'));
    const entry = patches.find((path) => path.split('/').at(-1) === 'main.pd') ??
      patches.sort((a, b) => a.split('/').length - b.split('/').length)[0];
    if (!entry) throw new Error('Choose a .pd patch, a project ZIP, or a project folder.');
    return open(entry, project);
  }
  const [compiled] = workflowDescriptorPaths(project);
  if (compiled) {
    const descriptor = workflowMetadata(compiled, project);
    if (descriptor?.format === 'pd-workflow-project/v1' && descriptor.runtimeSource === 'pd') {
      const entry = projectDirectory(compiled) + relativeFlowPath(descriptor.entry);
      if (!entry.endsWith('.pd') || !project.has(entry)) throw new Error(`Compiled workflow ${compiled} has no Pd entry file.`);
      return open(entry, project);
    }
    const { entry } = await loadWorkflowProject(compiled, (path) => project.get(path));
    await open(projectDirectory(compiled) + entry, project);
    return;
  }
  const native = nativeWorkflowEntry(project);
  if (native) {
    await open(native.entry, project);
    return;
  }
  const patches = [...project.keys()].filter((path) => path.endsWith('.pd'));
  const spec = [...project.keys()].find((path) => path.endsWith('.pd-flow.json') &&
    (!patches.length || containsOnlyWorkflowDependencies(path)));
  if (spec) return importManifest(spec, project);

  function containsOnlyWorkflowDependencies(path) {
    try {
      const { format, inputs } = JSON.parse(sourceText(project.get(path)));
      if (format !== 'pd-flow/v1' || !Array.isArray(inputs)) return false;
      const base = path.slice(0, path.lastIndexOf('/') + 1);
      const files = new Set(inputs.map((input) => base + input));
      return patches.every((patch) => files.has(patch));
    } catch {
      return false;
    }
  }
  let entry = patches.find((path) => path.split('/').at(-1) === 'main.pd');
  if (!entry && patches.length > 1) {
    const annotated = embeddedWorkflowEntries(project);
    if (annotated.length === 1) [entry] = annotated;
  }
  entry ??= patches.sort((a, b) => a.split('/').length - b.split('/').length)[0];
  if (!entry) throw new Error('Choose a .pd patch, a .pd-flow.json workflow, a project ZIP, or a project folder.');
  await open(entry, project);
}

async function toggleAudio() {
  await context.resume();
  const enabled = !dsp;
  dsp = await audio.command('dsp', enabled);
  audioButton.setAttribute('aria-pressed', String(dsp));
  byId('audio-label').textContent = dsp ? 'Stop audio' : 'Start audio';
  byId('console-dsp').checked = dsp;
  byId('console-audio').textContent = dsp ? 'Audio on' : 'Audio off';
  report(dsp ? 'DSP on' : 'DSP off');
}

async function toggleMicrophone() {
  if (microphone) {
    microphone.disconnect();
    microphone.mediaStream.getTracks().forEach((track) => track.stop());
    microphone = undefined;
  } else {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    await audio.ready;
    microphone = context.createMediaStreamSource(stream);
    microphone.connect(audio.node);
  }
  microphoneButton.setAttribute('aria-pressed', String(Boolean(microphone)));
}

function downloadFile(path, data, mime = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = path.split('/').at(-1);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let assetListRequest = 0, assetRefreshFrame;

async function listAssets() {
  const request = ++assetListRequest;
  const generation = session;
  const list = byId('asset-list');
  if (!current) {
    list.replaceChildren();
    return;
  }
  const paths = (await audio.command('files')).filter((path) => !path.endsWith('.pd'));
  if (request !== assetListRequest || generation !== session) return;
  if (!paths.length) {
    list.textContent = 'No project assets';
    return;
  }
  const entries = document.createDocumentFragment();
  for (const path of paths) {
    const button = document.createElement('button');
    button.className = 'project-entry';
    button.textContent = path;
    button.title = `Download ${path}`;
    button.addEventListener('click', () => run(async () => {
      downloadFile(path, await audio.command('readFile', path));
    }));
    entries.append(button);
  }
  list.replaceChildren(entries);
}

function runFileTask(action) {
  if (fileTask) return;
  fileTask = true;
  run(async () => {
    try {
      await action();
    } finally {
      fileTask = false;
      showFileRequest();
    }
  });
}

function patchDirectory() {
  return current?.slice(0, Math.max(0, current.lastIndexOf('/'))) ?? '';
}

async function showProjectFiles(options) {
  menus.close();
  const entries = await audio.command('fileEntries');
  return chooseFile({ ...entries, start: patchDirectory(), ...options });
}

function showFileRequest() {
  if (fileTask || !dialogQueue.length) return;
  const { id, path, mode } = dialogQueue.shift();
  runFileTask(async () => {
    const requested = path.replace(/^\/project-\d+(\/|$)/, '/');
    const start = !requested || requested === '""' || /[\\\0]/.test(requested) ? patchDirectory() :
      requested.startsWith('/') ? requested : [patchDirectory(), requested].filter(Boolean).join('/');
    const result = await showProjectFiles({
      title: ['Open', 'Select Directory', 'Open', 'Save As'][mode],
      mode: ['file', 'directory', 'multiple', 'save'][mode],
      start, importFiles: mode !== 3,
    });
    let selection = result?.name ?? result;
    if (result?.files) {
      selection = new Map(await Promise.all(result.files.map(async (file) => [
        file.webkitRelativePath || file.name, new Uint8Array(await file.arrayBuffer()),
      ])));
    }
    await audio.command('finishDialog', id, selection);
    if (selection && byId('assets').open) await listAssets();
  });
}

const controls = ['new', 'open', 'open-pd-source', 'open-workflow-json', 'folder', 'download', 'save-as', 'download-project', 'apply', 'check-source',
  'graph-tab', 'source-tab', 'send-data', 'data-results', 'test-pd-patch', 'add-project-files', 'edit', 'audio', 'microphone'];
const exampleButtons = [...document.querySelectorAll('.example')].filter((button) =>
  dataLibraryEnabled || !button.closest('[data-library]'));
for (const id of controls) byId(id).disabled = true;
for (const button of exampleButtons) {
  button.disabled = true;
  button.addEventListener('click', () => run(() => example(button.dataset.example)));
}
const sendDataDialog = byId('send-data-dialog');
const sendDataReceiver = byId('send-data-receiver');
const sendDataValue = byId('send-data-value');
const sendDataError = byId('send-data-error');
const sendDataCancel = byId('send-data-cancel');
const sendDataSubmit = byId('send-data-submit');
byId('send-data').addEventListener('click', () => run(async () => {
  if (!current || busy || !await commitOpenText() || busy) return;
  if (!await refreshReceiverSuggestions()) return;
  sendDataError.hidden = true;
  sendDataDialog.showModal();
  sendDataReceiver.focus();
}));
sendDataCancel.addEventListener('click', () => sendDataDialog.close());
sendDataDialog.addEventListener('cancel', (event) => {
  if (sendDataSubmit.disabled) event.preventDefault();
});
byId('send-data-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || sendDataSubmit.disabled) return;
  sendDataError.hidden = true;
  sendDataCancel.disabled = sendDataSubmit.disabled = true;
  try {
    const receiver = sendDataReceiver.value;
    await audio.command('sendData', receiver, parseJson(sendDataValue.value));
    sendDataDialog.close();
    report(`Sent data to ${receiver}.`);
    void run(refreshValues);
  } catch (error) {
    sendDataError.textContent = error.message;
    sendDataError.hidden = false;
  } finally {
    sendDataCancel.disabled = sendDataSubmit.disabled = false;
  }
});
byId('folder').addEventListener('click', () => byId('directory').click());
byId('directory').addEventListener('change', (event) => {
  const selection = [...event.target.files];
  event.target.value = '';
  run(() => importFiles(selection));
});
byId('open').addEventListener('click', () => runFileTask(async () => {
  const result = await showProjectFiles({ title: 'Open', mode: 'multiple', patch: true, importFiles: true });
  if (!result) return;
  if (result.files) await importFiles(result.files);
  else if (result.paths[0] === current) focusPatchWindow(rootWindow, true);
  else if (await commitOpenText()) {
    await flushWindowBounds();
    const project = new Map();
    for (const path of await audio.command('files')) project.set(path, await audio.command('readFile', path));
    await open(result.paths[0], project);
  }
}));
const pasteWorkflowDialog = byId('paste-workflow-dialog');
const pasteWorkflowText = byId('paste-workflow-text');
const pasteWorkflowFiles = byId('paste-workflow-files');
const pasteWorkflowFolder = byId('paste-workflow-folder');
const pasteWorkflowError = byId('paste-workflow-error');
const pasteWorkflowSubmit = byId('paste-workflow-submit');
const pasteWorkflowCancel = byId('paste-workflow-cancel');
const pastePdPath = byId('paste-pd-path');
const pasteDrafts = new Map();
let pastingPd = false;
function showPasteDialog(native) {
  pasteDrafts.set(pastingPd, pasteWorkflowText.value);
  pastingPd = native;
  pasteWorkflowText.value = pasteDrafts.get(native) ?? '';
  byId('paste-workflow-title').textContent = native ? 'Paste Pd patch' : 'Paste workflow JSON';
  byId('paste-workflow-label').textContent = native ? 'Pd source' : 'Workflow manifest';
  byId('paste-pd-path-label').hidden = pastePdPath.hidden = !native;
  pasteWorkflowError.hidden = true;
  pasteWorkflowDialog.showModal();
  pasteWorkflowText.focus();
}
byId('open-pd-source').addEventListener('click', () => showPasteDialog(true));
byId('open-workflow-json').addEventListener('click', () => showPasteDialog(false));
pasteWorkflowCancel.addEventListener('click', () => pasteWorkflowDialog.close());
pasteWorkflowDialog.addEventListener('cancel', (event) => {
  if (pasteWorkflowSubmit.disabled) event.preventDefault();
});
byId('paste-workflow-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pasteWorkflowSubmit.disabled) return;
  const project = new Map();
  const folderFiles = new Map();
  pasteWorkflowError.hidden = true;
  pasteWorkflowSubmit.disabled = pasteWorkflowCancel.disabled = true;
  try {
    const entry = pastingPd ? relativeFlowPath(pastePdPath.value.trim() || 'untitled.pd') : undefined;
    if (entry && !entry.endsWith('.pd')) throw new Error('Use a patch path ending in .pd.');
    const companionDirectory = entry ? projectDirectory(entry) : '';
    for (const file of pasteWorkflowFiles.files) {
      const path = companionDirectory + relativeFlowPath(file.name);
      if (project.has(path)) throw new Error(`Duplicate project file: ${path}.`);
      project.set(path, new Uint8Array(await file.arrayBuffer()));
    }
    for (const file of pasteWorkflowFolder.files) {
      const relative = file.webkitRelativePath;
      const path = relativeFlowPath(relative ? relative.slice(relative.indexOf('/') + 1) : file.name);
      if (project.has(path) || folderFiles.has(path)) throw new Error(`Duplicate project file: ${path}.`);
      folderFiles.set(path, file);
    }
    const includes = (path) => project.has(path) || folderFiles.has(path);
    let opened;
    if (entry) {
      if (includes(entry)) throw new Error(`The patch path matches an imported file: ${entry}.`);
      for (const [path, file] of folderFiles) project.set(path, new Uint8Array(await file.arrayBuffer()));
      project.set(entry, pasteWorkflowText.value);
      opened = await open(entry, project);
    } else {
      let stem = 'workflow';
      for (let suffix = 2; includes(`${stem}.pd-flow.json`) || includes(`${stem}.pd`); suffix++) stem = `workflow-${suffix}`;
      const spec = `${stem}.pd-flow.json`;
      project.set(spec, pasteWorkflowText.value);
      opened = await importManifest(spec, project, folderFiles);
    }
    if (opened) {
      pasteWorkflowText.value = pasteWorkflowFiles.value = pasteWorkflowFolder.value = '';
      if (entry) pastePdPath.value = 'untitled.pd';
      pasteWorkflowDialog.close();
    }
  } catch (error) {
    const location = error.manifest && [error.manifest.file, error.manifest.pointer].filter(Boolean).join(' ');
    pasteWorkflowError.textContent = location ? `${location}\n${error.message}` : error.message;
    pasteWorkflowError.hidden = false;
  } finally {
    pasteWorkflowSubmit.disabled = pasteWorkflowCancel.disabled = false;
  }
});
byId('new').addEventListener('click', () => run(async () => {
  const entry = 'untitled.pd';
  await open(entry, new Map([[entry, '#N canvas 80 80 720 480 12;\n']]));
  setEditing(true);
  rootWindow.graph.focus();
}));
async function choosePatchSaveFile(name) {
  if (typeof window.showSaveFilePicker !== 'function') return;
  try {
    return await window.showSaveFilePicker({
      id: 'pd-patches',
      suggestedName: name,
      types: [{ description: 'Pure Data patch', accept: { 'text/plain': ['.pd'] } }],
      excludeAcceptAllOption: true,
    });
  } catch (error) {
    if (error.name === 'AbortError') return null;
    if (error.name !== 'SecurityError') throw error;
  }
}

async function savePatchOnComputer(chooseNew) {
  if (!current || busy) return;
  const generation = session;
  const entry = current;
  const name = savedPatchFile?.name ?? entry.split('/').at(-1);
  // Open the picker before awaiting edits. The browser needs the Save gesture.
  const file = (!chooseNew && savedPatchFile) || await choosePatchSaveFile(name);
  if (file === null || session !== generation || busy || !await commitOpenText()) return;
  await flushWindowBounds();
  if (session !== generation || busy) return;
  const contents = source.value;
  if (!file) {
    downloadFile(name, contents, 'text/plain');
    return;
  }
  const output = await file.createWritable();
  try {
    await output.write(contents);
    await output.close();
  } catch (error) {
    await output.abort().catch(() => {});
    throw error;
  }
  if (session !== generation) return;
  savedPatchFile = file;
  report(`Saved ${file.name}.`);
}

byId('download').addEventListener('click', () => runFileTask(() => savePatchOnComputer(false)));
byId('save-as').addEventListener('click', () => runFileTask(() => savePatchOnComputer(true)));

async function workflowPackage(entry, snapshot, definition) {
  const read = (path) => snapshot.get(path);
  const project = definition.patch ? await loadPdWorkflow(entry, read, definition.patch) :
    await loadWorkflowProject(definition.path, read, entry);
  const base = definition.compiled ? projectDirectory(definition.path) : '';
  const paths = workflowPatchFiles(project, snapshot, base);
  const packageFiles = new Map();
  for (const [file, content] of paths) {
    if (!project.files.has(file) && /\.pd-(?:flow|lib|contract|project)\.json$/.test(file)) continue;
    packageFiles.set(base + file, content);
  }
  const matches = definition.compiled ? project.verifiedPatch : matchesCompiledPatch(project, snapshot.get(entry));
  return {
    ...project, entry, files: packageFiles, checks: matches ? project.checks : [],
    hostRequests: matches ? project.hostRequests : project.hostRequests.map((request) => ({ ...request, sites: [] })),
  };
}

byId('download-project').addEventListener('click', () => run(async () => {
  if (!await commitOpenText()) return;
  await flushWindowBounds();
  if (!current || busy) return;
  const button = byId('download-project');
  busy = true;
  button.disabled = true;
  try {
    const archive = await audio.command('snapshotFiles');
    archive.set(current, source.value);
    for (const [path, contents] of companionDrafts) archive.set(path, contents);
    const definition = workflowDefinition(current, archive);
    if (definition) {
      const project = await workflowPackage(current, archive, definition);
      if (project.files.has(compiledWorkflowFilename)) throw new Error(`Project input conflicts with ${compiledWorkflowFilename}.`);
      const nativePatch = definition.embedded ? definition.patch : undefined;
      const descriptor = await compiledWorkflowDescriptor(project, { nativePatch });
      archive.set(compiledWorkflowFilename, JSON.stringify(descriptor, null, 2) + '\n');
    }
    downloadFile(current.replace(/\.pd$/, '.zip'), projectZip(archive), 'application/zip');
  } finally {
    busy = false;
    button.disabled = false;
  }
}));
byId('refresh-assets').addEventListener('click', () => run(listAssets));
const projectFilePicker = byId('project-file-picker');
let destinationPatch;
byId('add-project-files').addEventListener('click', () => {
  if (!current || busy) return;
  destinationPatch = { entry: current, generation: session };
  projectFilePicker.click();
});
projectFilePicker.addEventListener('cancel', () => { destinationPatch = undefined; });
projectFilePicker.addEventListener('change', () => {
  const selection = [...projectFilePicker.files];
  const destination = destinationPatch;
  destinationPatch = undefined;
  projectFilePicker.value = '';
  if (!selection.length || !destination) return;
  runFileTask(async () => {
    if (destination.generation !== session || destination.entry !== current) {
      throw new Error('The open patch changed before the files could be added.');
    }
    if (busy) throw new Error('Wait for the current Pd operation to finish before adding files.');
    busy = true;
    try {
      const additions = new Map();
      const base = projectDirectory(destination.entry);
      for (const file of selection) {
        const path = base + relativeFlowPath(file.name);
        if (additions.has(path)) throw new Error(`More than one selected file is named ${path}.`);
        additions.set(path, new Uint8Array(await file.arrayBuffer()));
      }
      await audio.command('addProjectFiles', additions);
      for (const [path, content] of additions) files.set(path, content);
      updateCompanionFiles();
      resetSourceCheck();
      projectList();
      await listAssets();
      report(`Added ${additions.size} ${additions.size === 1 ? 'file' : 'files'}.`);
    } finally {
      busy = false;
    }
  });
});
byId('assets').addEventListener('toggle', (event) => {
  if (event.target.open) run(listAssets);
});

let companionSourceError;
let editingCompanion;

function selectSourceError(field, contents, { line, column, length }) {
  let offset = 0;
  for (let index = 1; index < line; index++) offset = contents.indexOf('\n', offset) + 1;
  offset += column - 1;
  // Textareas normalize CRLF and CR even when a patch file preserves them.
  const prefix = contents.slice(0, offset).replace(/\r\n?/g, '\n');
  const selection = contents.slice(offset, offset + length).replace(/\r\n?/g, '\n');
  field.focus();
  field.setSelectionRange(prefix.length, prefix.length + selection.length);
  const lineHeight = parseFloat(getComputedStyle(field).lineHeight);
  field.scrollTop = Math.max(0, (prefix.split('\n').length - 1) * lineHeight - field.clientHeight / 2);
}

function updateCompanionFiles() {
  const selected = companionSourceFile.value;
  const paths = [...files.keys()].filter((path) => path !== current && path.endsWith('.pd')).sort();
  companionSourceControls.hidden = !paths.length;
  applySource.textContent = companionDrafts.size ? 'Apply drafts' : 'Apply source';
  companionSourceFile.replaceChildren(...paths.map((path) => new Option(companionDrafts.has(path) ? `${path} (draft)` : path, path)));
  if (paths.includes(selected)) companionSourceFile.value = selected;
}

function editCompanionSource(path, contents, location) {
  if (busy || sourceCheck) return;
  editingCompanion = path;
  byId('source-error-path').textContent = location ? `${path}:${location.line}:${location.column}` : path;
  sourceErrorText.value = contents;
  discardCompanionDraft.hidden = !companionDrafts.has(path);
  sourceErrorDialog.showModal();
  if (location) selectSourceError(sourceErrorText, contents, location);
  else sourceErrorText.focus();
}

viewSourceError.addEventListener('click', () => {
  if (!companionSourceError) return;
  const { contents, location } = companionSourceError;
  editCompanionSource(location.file, contents, location);
});

byId('edit-companion-source').addEventListener('click', () => {
  const path = companionSourceFile.value;
  if (files.has(path)) editCompanionSource(path, companionDrafts.get(path) ?? sourceText(files.get(path)));
});

byId('keep-companion-draft').addEventListener('click', () => {
  if (!editingCompanion) return;
  const original = sourceText(files.get(editingCompanion));
  if (sourceErrorText.value === original.replace(/\r\n?/g, '\n')) {
    if (!companionDrafts.delete(editingCompanion)) {
      sourceErrorDialog.close();
      return;
    }
  } else {
    const newline = original.match(/\r\n|\n|\r/)?.[0];
    const uniform = newline && newline !== '\n' && !/[\r\n]/.test(original.replaceAll(newline, ''));
    companionDrafts.set(editingCompanion, uniform ? sourceErrorText.value.replaceAll('\n', newline) : sourceErrorText.value);
  }
  resetSourceCheck();
  updateCompanionFiles();
});

discardCompanionDraft.addEventListener('click', () => {
  if (!editingCompanion) return;
  companionDrafts.delete(editingCompanion);
  resetSourceCheck();
  updateCompanionFiles();
});

function resetSourceCheck() {
  if (sourceCheck) {
    sourceCheck.abort();
    sourceCheck = undefined;
    checkSource.disabled = testSource.disabled = runSource.disabled = false;
  }
  sourceCheckStatus.textContent = '';
  viewSourceError.hidden = true;
  companionSourceError = undefined;
  editingCompanion = undefined;
  sourceErrorText.value = '';
  sourceErrorDialog.close();
}

async function checkSourceDraft(action) {
  if (!sourceView || !current || busy || sourceCheck) return;
  resetSourceCheck();
  const entry = current;
  const draft = source.value;
  const check = new AbortController();
  sourceCheck = check;
  checkSource.disabled = testSource.disabled = runSource.disabled = true;
  const tasks = {
    check: ['Checking Pd source…', 'Pd source check timed out.'],
    test: ['Testing Pd draft…', 'Pd draft tests timed out.'],
    run: ['Preparing Pd draft…', 'Pd draft preparation timed out.'],
  };
  const [pendingStatus, timeoutMessage] = tasks[action];
  sourceCheckStatus.textContent = pendingStatus;
  const timeout = setTimeout(() => check.abort(new Error(timeoutMessage)), 10000);
  let project;
  try {
    project = await audio.command('snapshotFiles');
    project.set(entry, draft);
    for (const [path, contents] of companionDrafts) project.set(path, contents);
    if (action === 'run') {
      const metadata = workflowMetadata(runtimeInputsPath(entry), project);
      const fallback = metadata?.format === 'pd-flow-inputs/v1' ? { runtime: metadata } : {};
      const definition = workflowDefinition(entry, project) ?? { path: entry, patch: fallback };
      const read = (path) => project.get(path);
      const workflow = definition.patch ? await loadPdWorkflow(entry, read, definition.patch) :
        await loadWorkflowProject(definition.path, read, entry);
      if (sourceCheck !== check) return;
      if (!hasDefaultOperation(workflow) && !workflow.operations.size) {
        sourceCheckStatus.textContent = 'Add @workflow or @operation settings to run this draft.';
        return;
      }
      draftRun = { workflow, definition, files: project, values: new Map(), fileRows: new Map() };
      sourceCheckStatus.textContent = '';
      showWorkflowDialog();
    } else if (action === 'test') {
      const definition = workflowDefinition(entry, project);
      const result = await testWorkflowWorker(definition?.path ?? entry, undefined, {
        entry, patch: definition?.patch, patchFiles: project, signal: check.signal,
      });
      if (sourceCheck !== check) return;
      sourceCheckStatus.textContent = result.ok ? 'Draft tests passed.' : 'Draft tests failed.';
      showTestReport(entry, result, { draft: true });
      workflowReportStatus.hidden = true;
      workflowReportDialog.showModal();
    } else {
      await inspectWorkflowWorker(entry, undefined, { patchFiles: project, signal: check.signal });
      if (sourceCheck === check) sourceCheckStatus.textContent = 'Pd loaded the draft.';
    }
  } catch (error) {
    if (sourceCheck === check) {
      sourceCheckStatus.textContent = error.message;
      const location = error.sourceLocation;
      if (location?.file === entry) {
        if (source.value === draft) selectSourceError(source, draft, location);
      } else if (location && project?.has(location.file)) {
        companionSourceError = { contents: sourceText(project.get(location.file)), location };
        viewSourceError.hidden = false;
      }
    }
  } finally {
    clearTimeout(timeout);
    if (sourceCheck === check) {
      sourceCheck = undefined;
      checkSource.disabled = testSource.disabled = runSource.disabled = false;
    }
  }
}

source.addEventListener('input', resetSourceCheck);
checkSource.addEventListener('click', () => checkSourceDraft('check'));
testSource.addEventListener('click', () => checkSourceDraft('test'));
runSource.addEventListener('click', () => checkSourceDraft('run'));
applySource.addEventListener('click', () => run(async () => {
  const updated = new Map([...files, ...companionDrafts]).set(current, source.value);
  await open(current, updated, undefined, true);
}));
graphTab.addEventListener('click', () => { setView(false); run(refreshValues); });
sourceTab.addEventListener('click', () => run(async () => {
  if (await commitOpenText()) setView(true);
}));
for (const action of ['undo', 'redo']) {
  byId(action).addEventListener('click', () => run(async () => {
    const model = activeWindow;
    if (busy || sourceView || !await model.view.commitText() || activeWindow !== model ||
        !model.view.snapshot?.[action]) return;
    model.view.endDraft(model.view.draft);
    if (!model.view.edit) setEditing(true);
    if (await editPatch(action, [], model)) model.graph.focus({ preventScroll: true });
  }));
}

for (const action of [...Object.values(editShortcuts), 'paste-replace', 'tidy']) {
  byId(action).addEventListener('click', () => run(async () => {
    const model = activeWindow;
    if (busy || sourceView || !await model.view.commitText() || activeWindow !== model) return;
    const canvas = model.view;
    canvas.endDraft(canvas.draft);
    if (!canvas.edit) setEditing(true);
    if (action === 'select-all') {
      canvas.selectBoxes(canvas.selectedIds.length === canvas.elements.size ? [] : [...canvas.elements.keys()]);
    } else if (action === 'copy') {
      clipboardContents = await audio.command('copy', model.path, canvas.selectedIds);
      reflectEditMenu();
    } else {
      const cord = canvas.selectedCord;
      const count = canvas.snapshot.nodes.length;
      const edited = await editPatch(action, [canvas.selectedIds, cord && cordPorts(cord)], model);
      if (edited && cord && (action === 'triggerize' || action === 'connect-selection')) {
        if (action === 'triggerize' && canvas.snapshot.nodes.length > count && activeWindow === model) {
          const inserted = canvas.snapshot.nodes[canvas.selected];
          if (canEditText(inserted)) {
            canvas.beginText(inserted);
            return;
          }
        }
        const surviving = canvas.snapshot.cords.find(({ from, outlet, to, inlet }) =>
          from === cord.from && outlet === cord.outlet && to === cord.to && inlet === cord.inlet);
        if (surviving) canvas.selectCord(surviving);
      }
    }
    if (activeWindow === model) model.graph.focus({ preventScroll: true });
  }));
}

byId('edit').addEventListener('click', () => run(async () => {
  const model = activeWindow;
  if (!await model.view.commitText() || activeWindow !== model) return;
  setEditing(!view.edit);
  await refreshValues();
}));
byId('font').addEventListener('click', () => run(openFontEditor));
for (const [id, factor] of [['zoom-in', 2], ['zoom-out', 1]]) {
  byId(id).addEventListener('click', () => run(async () => {
    const model = activeWindow;
    if (busy || sourceView || !await model.view.commitText() || activeWindow !== model) return;
    model.view.endDraft(model.view.draft);
    if (await editPatch('zoom', [factor], model)) model.graph.focus({ preventScroll: true });
  }));
}

async function putBox(kind) {
  const model = activeWindow;
  if (!current || busy || !await model.view.commitText() || activeWindow !== model) return;
  if (sourceView) setView(false);
  if (kind === 'array') {
    view.endDraft(view.draft);
    await showNewArrayEditor(model);
    return;
  }
  if (!view.edit) setEditing(true);
  view.beginNew(kind);
}

const putMenu = document.querySelector('[data-menu="Put"]');
for (const [index, items] of putGroups.entries()) {
  if (index) putMenu.append(document.createElement('hr'));
  for (const { kind, label, key } of items) {
    const button = document.createElement('button');
    button.dataset.put = kind;
    button.textContent = label;
    if (key) {
      const shift = /[A-Z]/.test(key) ? 'Shift+' : '';
      button.setAttribute('aria-keyshortcuts', `${shift}Control+${key} ${shift}Meta+${key}`);
      const shortcut = document.createElement('span');
      shortcut.className = 'menu-key';
      shortcut.setAttribute('aria-hidden', 'true');
      shortcut.textContent = `${shift}Ctrl+${key}`;
      button.append(shortcut);
    }
    button.addEventListener('click', () => run(() => putBox(kind)));
    putMenu.append(button);
  }
}
function updateFindLabel() {
  const name = findTarget === consoleWindow ? 'Pd window' : findTarget?.label;
  findResult.textContent = `Search in ${name ?? 'Pd window'} for:`;
}

function setFindTarget(target) {
  if (findWindow.hidden || searching || target === findTarget) return;
  findTarget = target;
  updateFindLabel();
}

function showFind() {
  const target = frontWindow === findWindow ? findTarget : frontWindow === consoleWindow ? consoleWindow : activeWindow;
  findWindow.hidden = false;
  setFindTarget(target);
  if (!findWindow.style.width) setWindowGeometry(findWindow, { x: 150, y: 150, width: 475, height: 125 });
  raiseWindow(findWindow);
  findHistoryIndex = findHistory.length;
  findInput.focus({ preventScroll: true });
  findInput.select();
}

function closeFind() {
  findWindow.hidden = true;
  if (frontWindow !== findWindow) return;
  if (findTarget === consoleWindow) showConsole(true);
  else focusPatchWindow(findTarget && patchWindows.has(findTarget.key) ? findTarget : activeWindow, true);
}

async function showFindMatch(start, match) {
  if (sourceView) setView(false);
  const model = match.path.length ? await openPatchWindow(start, match.path) : start;
  const node = model?.view.snapshot?.nodes.find(({ id }) => id === match.index);
  if (!node || node.type < 0) return false;
  if (!await model.view.commitText()) return false;
  focusPatchWindow(model, true);
  if (!model.view.edit) setEditing(true);
  model.view.select(node.id);
  model.view.elements.get(node.id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  await refreshValues();
  return true;
}

async function findInPatch(model, query, whole) {
  if (!model?.view.snapshot || patchWindows.get(model.key) !== model || !await model.view.commitText()) return;
  const index = lastFind?.model === model && lastFind.query === query && lastFind.whole === whole ? lastFind.next : 0;
  const generation = session;
  const { count, match } = await audio.command('find', model.path, query, whole, index);
  if (session !== generation || patchWindows.get(model.key) !== model) return;
  lastFind = { model, query, whole, next: match ? index + 1 : 0 };
  byId('find-again').disabled = false;
  const shown = match && await showFindMatch(model, match);
  const text = query.length > 20 ? query.slice(0, 20) + '...' : query;
  findResult.textContent = shown ? `Showing ${index + 1} out of ${count} items in ${model.label}`
    : count && !match ? `Showed last '${text}' in ${model.label}`
    : `Couldn't find '${text}' in ${model.label}`;
  report(findResult.textContent);
}

function findInConsole(query) {
  const pattern = [...query].map((char) => '\\^$.*+?()[]{}|'.includes(char) ? '\\' + char : char).join('');
  consoleQuery = new RegExp(pattern, 'giu');
  if (logFrame !== undefined) cancelAnimationFrame(logFrame);
  drawLog();
  showConsole(true);
  const match = log.querySelector('mark');
  match?.scrollIntoView({ block: 'nearest' });
  findResult.textContent = match ? `Found '${query}' in Pd window` : `Couldn't find '${query}' in Pd window`;
  report(findResult.textContent);
}

function runFind(action) {
  if (searching || busy) return;
  searching = true;
  byId('find-submit').disabled = true;
  run(async () => {
    try {
      await action();
    } finally {
      searching = false;
      byId('find-submit').disabled = false;
    }
  });
}

byId('show-find').addEventListener('click', showFind);
byId('find-close').addEventListener('click', closeFind);
byId('find-close-window').addEventListener('click', closeFind);
enableWindowControls(findWindow, () => raiseWindow(findWindow));
findWindow.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeFind();
});
findInput.addEventListener('keydown', (event) => {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const step = event.key === 'ArrowUp' ? -1 : 1;
  findHistoryIndex = Math.min(findHistory.length, Math.max(0, findHistoryIndex + step));
  findInput.value = findHistory[findHistoryIndex] ?? '';
});
byId('find-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = findInput.value;
  if (!query.trim()) return;
  const target = findTarget;
  const whole = byId('find-whole').checked;
  runFind(async () => {
    if (findHistory.at(-1) !== query) findHistory.push(query);
    findHistoryIndex = findHistory.length;
    if (target === consoleWindow) findInConsole(query);
    else await findInPatch(target, query, whole);
    if (!findWindow.hidden) {
      raiseWindow(findWindow);
      findInput.focus({ preventScroll: true });
      findInput.select();
    }
  });
});
byId('find-again').addEventListener('click', () => {
  if (!lastFind) return;
  const { model, query, whole } = lastFind;
  runFind(() => findInPatch(model, query, whole));
});
byId('find-last-error').addEventListener('click', () => runFind(async () => {
  if (!current || !await commitOpenText()) return;
  const generation = session;
  const { count, match } = await audio.command('findLastError');
  if (session !== generation) return;
  if (match && await showFindMatch(rootWindow, match)) return;
  print(count < 0 ? 'No trackable error yet.\n' : 'The box that reported the last error could not be found.\n');
  showConsole(true);
}));
function showConsole(visible) {
  const shell = consoleWindow;
  shell.hidden = !visible;
  if (visible) {
    if (!shell.style.width) setWindowGeometry(shell, { x: 0, y: 0, width: 498, height: 398 });
    raiseWindow(shell);
    setFindTarget(consoleWindow);
  } else if (frontWindow === shell) {
    focusPatchWindow(activeWindow, true);
  }
  byId('toggle-console').setAttribute('aria-expanded', String(visible));
}
menus.mount(consoleWindow, true);
enableWindowControls(consoleWindow, () => {
  raiseWindow(consoleWindow);
  setFindTarget(consoleWindow);
});
byId('toggle-console').addEventListener('click', () => showConsole(true));
byId('console-close').addEventListener('click', () => showConsole(false));
byId('parent-window').addEventListener('click', () => focusPatchWindow(parentPatchWindow(activeWindow), true));
const desktopResize = new ResizeObserver(() => {
  for (const shell of desktop.querySelectorAll('.pd-window')) keepWindowVisible(shell);
});
desktopResize.observe(desktop);
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('.canvas-popup')) hideGraphMenu();
});
document.addEventListener('keydown', (event) => {
  const command = event.ctrlKey || event.metaKey;
  if (!event.defaultPrevented && command && !event.altKey && !document.querySelector('dialog[open]')) {
    const key = event.key.toLowerCase();
    const id = event.shiftKey ? (key === 's' ? 'save-as' : undefined) :
      { n: 'new', o: 'open', s: 'download', f: 'show-find', g: 'find-again' }[key];
    const button = id && byId(id);
    if (button && !button.disabled && (frontWindow !== consoleWindow || !button.hasAttribute('data-patch-command'))) {
      event.preventDefault();
      button.click();
      return;
    }
  }
  if (!event.defaultPrevented && command && !event.altKey &&
      event.target.closest('.graph') && !event.target.matches('input, textarea, select')) {
    if (['+', '=', '-'].includes(event.key)) {
      event.preventDefault();
      byId(event.key === '-' ? 'zoom-out' : 'zoom-in').click();
      return;
    }
    if (event.key.toLowerCase() === 'z') {
      event.preventDefault();
      byId(event.shiftKey ? 'redo' : 'undo').click();
      return;
    }
    const editAction = event.shiftKey ? (event.key.toLowerCase() === 'r' ? 'tidy' : undefined) :
      editShortcuts[event.key.toLowerCase()];
    if (editAction && !byId(editAction).disabled) {
      event.preventDefault();
      byId(editAction).click();
      return;
    }
    const item = [...putItems.values()].find(({ key }) => key === event.key.toUpperCase() &&
      event.shiftKey === /[A-Z]/.test(key));
    if (item) {
      event.preventDefault();
      run(() => putBox(item.kind));
      return;
    }
  }
  if (!graphPopup.hidden && ['ArrowDown', 'ArrowUp', 'Escape'].includes(event.key)) {
    event.preventDefault();
    if (event.key === 'Escape') hideGraphMenu()?.model.graph.focus({ preventScroll: true });
    else {
      const next = document.activeElement === byId('popup-open') ? 'popup-properties' : 'popup-open';
      byId(next).focus({ preventScroll: true });
    }
    return;
  }
});
byId('remove').addEventListener('click', () => run(() => {
  view.endDraft(view.draft);
  return view.selectedCord ? editPatch('wire', [...cordPorts(view.selectedCord), 0]) :
    editPatch('clear-selection', [view.selectedIds]);
}));
byId('edit-selected').addEventListener('click', () => view.beginText(view.snapshot.nodes[view.selected]));
byId('edit-config').addEventListener('click', () => run(async () => {
  if (await view.commitText()) await openBoxEditor(view.snapshot.nodes[view.selected]);
}));
byId('canvas-properties').addEventListener('click', () => run(openCanvasEditor));
byId('popup-properties').addEventListener('click', () => {
  const target = hideGraphMenu();
  if (target) run(() => openCanvasEditor(target));
});
byId('popup-open').addEventListener('click', () => {
  const target = hideGraphMenu();
  if (target) run(() => openPatchWindow(target.model, target.path));
});
byId('box-editor-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(saveBoxEditor);
});
byId('box-editor-text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    run(saveBoxEditor);
  }
});
byId('box-editor-cancel').addEventListener('click', () => byId('box-editor').close());
byId('box-editor').addEventListener('cancel', (event) => {
  if (byId('box-editor-apply').disabled) event.preventDefault();
});
byId('box-editor').addEventListener('close', () => { boxEditor = undefined; });
byId('clear-console').addEventListener('click', () => {
  logEntries.length = logLength = 0;
  log.replaceChildren();
});
logLevel.addEventListener('change', () => {
  byId('console-level-value').textContent = logLevel.value;
  if (logFrame !== undefined) cancelAnimationFrame(logFrame);
  drawLog();
});
audioButton.addEventListener('click', () => run(toggleAudio));
byId('console-dsp').addEventListener('change', () => run(async () => {
  try {
    await toggleAudio();
  } finally {
    byId('console-dsp').checked = dsp;
  }
}));
microphoneButton.addEventListener('click', () => run(toggleMicrophone));
byId('midi-enable').addEventListener('click', (event) => run(async () => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const access = await navigator.requestMIDIAccess();
    attachMidi(access, audio, byId('midi-input'), byId('midi-output'), showError);
    button.hidden = true;
    byId('midi-ports').hidden = false;
  } finally {
    button.disabled = false;
  }
}));
window.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  run(() => importFiles([...event.dataTransfer.files]));
});

run(async () => {
  const patchFont = document.fonts.load('700 12px "Pd Mono"').catch(() => []);
  const tkFont = (window.devicePixelRatio === 1 ? loadTkFont() : Promise.resolve()).catch(() => undefined);
  context = new AudioContext();
  audio = new PdAudio(context);
  audio.addEventListener('print', ({ detail }) => print(detail.message, detail.level));
  audio.addEventListener('file-written', ({ detail: { path } }) => {
    const message = `Wrote ${path}`;
    report(message);
    print(message + '\n');
    if (byId('assets').open) assetRefreshFrame ??= requestAnimationFrame(() => {
      assetRefreshFrame = undefined;
      if (byId('assets').open) run(listAssets);
    });
  });
  audio.addEventListener('failure', ({ detail }) => showError(new Error(detail)));
  audio.addEventListener('dialog', ({ detail }) => {
    dialogQueue.push(detail);
    showFileRequest();
  });
  audio.addEventListener('meter', ({ detail }) => {
    byId('left').value = detail.peak[0];
    byId('right').value = detail.peak[1];
  });
  const [{ sampleRate, blockSize }] = await Promise.all([audio.ready, patchFont, tkFont]);
  audio.node.connect(context.destination);
  byId('format').textContent = `${(sampleRate / 1000).toLocaleString()} kHz · ${blockSize} samples`;
  showConsole(true);
  const requested = new URLSearchParams(window.location.search).get('example');
  const initialExample = exampleButtons.find(({ dataset }) =>
    dataset.example === requested || dataset.formerExample === requested)?.dataset.example ?? 'first-voice';
  try {
    await example(initialExample);
  } catch (error) {
    if (initialExample === 'first-voice') throw error;
    await example('first-voice');
    showError(error);
  }
  for (const id of controls) byId(id).disabled = false;
  byId('console-dsp').disabled = false;
  for (const button of exampleButtons) button.disabled = false;
  byId('midi-settings').hidden = typeof navigator.requestMIDIAccess !== 'function';
  async function pollPresentation() {
    await run(flushWindowBounds);
    await run(refreshValues);
    const controlsVisible = [...patchWindows.values()].some(({ view }) => view.widgetSurfaces.size > 0);
    setTimeout(pollPresentation, controlsVisible ? 32 : 180);
  }
  pollPresentation();
});

import { connectTutor } from './tutor-bridge.mjs';

async function tutorUnresolvedBoxes() {
  const unresolved = [];
  const paths = [[]];
  for (let index = 0; index < paths.length; index++) {
    const canvas = paths[index];
    const snapshot = canvas.length ? await audio.command('snapshot', canvas) : rootWindow.view.snapshot;
    for (const node of snapshot.nodes) {
      if (node.name === 'text' && node.type === 1 && node.text?.trim()) {
        unresolved.push({ canvas, index: node.id });
        if (unresolved.length === 300) return unresolved;
      }
      if (node.subpatch && !node.abstraction && canvas.length < 64) paths.push([...canvas, node.id]);
    }
  }
  return unresolved;
}

connectTutor(
  () => current && !busy ? { name: current, text: sourceText(files.get(current)), session } : null,
  ({ name, text, editable }) => run(async () => {
    await open(name, new Map([[name, text]]));
    setEditing(editable);
  }),
  tutorUnresolvedBoxes,
);
