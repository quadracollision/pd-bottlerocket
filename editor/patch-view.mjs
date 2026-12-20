import { paintArrays } from './array-plot.mjs';
import { BoxDraft } from './box-draft.mjs?v=f84eb00';
import { graphAxisLabels } from './graph-axes.mjs';
import { drawingTextOffset, scalarSize } from './scalar-scene.mjs';
import { paintTkLine } from './tk-shapes.mjs';
import { paintPdBox } from './widget-drawing.mjs';

const names = new Map([['bng', 'Bang'], ['tgl', 'Toggle']]);
const containsArray = (nodes) => nodes.some(({ type, name }) => type < 0 && name === 'array');
const boxKey = (path, id) => [...path.map((part) => part.id), id].join('/');

function boxOrigin(node) {
  return node.rect ?? node;
}

function sliderMapping({ min, max, logarithmic }) {
  if (min === max) return { encode: () => 0, decode: () => min };
  if (logarithmic && min !== 0 && max / min > 0) {
    const factor = max / min;
    return {
      encode: (value) => value / min > 0 ? Math.log(value / min) / Math.log(factor) : 0,
      decode: (unit) => min * factor ** unit,
    };
  }
  return {
    encode: (value) => (value - min) / (max - min),
    decode: (unit) => min + unit * (max - min),
  };
}

function addPorts(node, count, placement, edit, select) {
  for (let index = 0; index < count; index++) {
    const port = document.createElement(edit ? 'button' : 'span');
    port.className = `port ${placement}`;
    port.style.left = count > 1 ? `calc((100% - var(--port-width)) * ${index / (count - 1)})` : '0';
    if (edit) {
      // Stop each hit target halfway to its neighbors so crowded ports stay distinct.
      const spacing = count > 1 ? `calc((100% - var(--port-width)) / ${count - 1})` : '100%';
      port.style.setProperty('--port-hit-width', `max(1px, min(calc(var(--port-width) + 8px), ${spacing}))`);
      port.setAttribute('aria-label', `${placement} ${index + 1} of ${node.getAttribute('aria-label')}`);
      const mark = document.createElement('span');
      mark.className = 'port-mark';
      mark.setAttribute('aria-hidden', 'true');
      port.append(mark);
      if (placement === 'outlet') {
        port.addEventListener('pointerdown', (event) => {
          if (event.button === 0 && event.isPrimary) select(index, port, event);
        });
      }
      port.addEventListener('click', (event) => {
        event.stopPropagation();
        if (placement !== 'outlet' || event.detail === 0) select(index, port);
      });
    }
    node.append(port);
  }
}

export class PatchView {
  constructor(plane, canvas, container, actions) {
    Object.assign(this, { plane, canvas, container, actions });
    this.elements = new Map();
    this.valueElements = new Map();
    this.controls = new Map();
    this.widgetSurfaces = new Map();
    this.boxSurfaces = new Map();
    this.revision = 0;
    this.layers = new Map();
    this.edit = false;
    this.selectedIds = [];
    this.resize = new ResizeObserver(() => this.drawCords());
    this.resize.observe(plane);
    plane.addEventListener('pointermove', (event) => {
      this.pointer = this.pointAt(event);
      if (this.draft?.floating) this.moveDraft(this.pointer);
      if (this.wiring && (this.wiring.pointerId === undefined || this.wiring.pointerId === event.pointerId)) {
        this.wiring.point = this.pointer;
        this.queueCordPreview();
      }
    });
    plane.addEventListener('pointerdown', (event) => {
      this.blockDraftClick = false;
      this.leaveDraft(event);
      if (event.button === 0 && !event.defaultPrevented && !event.target.closest('.port')) this.cancelWire();
      if (this.edit && !this.draft && this.bounds && !event.defaultPrevented && event.button === 0 &&
          !event.target.closest('.pd-node')) {
        const cord = !event.altKey && this.cordAt(this.pointAt(event));
        if (cord) {
          this.plane.parentElement.focus({ preventScroll: true });
          this.selectCord(event.shiftKey && this.selectedCord === cord ? undefined : cord);
          event.preventDefault();
        } else this.beginRegion(event);
      }
    }, true);
    plane.addEventListener('pointerup', (event) => {
      if (this.wiring?.pointerId !== event.pointerId) return;
      this.wiring.pointerId = undefined;
      const port = document.elementFromPoint(event.clientX, event.clientY)?.closest('.port');
      if (port === this.wiring.port) return;
      const node = port?.closest('.pd-node');
      const id = Number(node?.dataset.id);
      if (port?.classList.contains('inlet') && this.elements.get(id) === node) {
        const index = [...node.querySelectorAll(':scope > .inlet')].indexOf(port);
        this.wire(id, 'inlet', index, port);
      } else {
        this.cancelWire();
      }
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      plane.addEventListener(type, (event) => {
        if (this.wiring?.pointerId === event.pointerId) this.cancelWire();
      });
    }
    plane.addEventListener('click', (event) => {
      if (!this.blockDraftClick || event.detail === 0) return;
      this.blockDraftClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }

  dispose() {
    this.endDraft(this.draft);
    this.endRegion?.();
    cancelAnimationFrame(this.cordPreviewFrame);
    this.resize.disconnect();
  }

  show(snapshot) {
    this.endRegion?.();
    this.revision++;
    this.snapshot = snapshot;
    this.elements.clear();
    this.valueElements.clear();
    this.controls.clear();
    this.widgetSurfaces.clear();
    this.boxSurfaces.clear();
    this.layers.clear();
    this.wiring = undefined;
    this.container.replaceChildren();
    const bounds = snapshot.nodes.map(boxOrigin).reduce((state, { x, y }) => ({
      left: Math.min(state.left, x), top: Math.min(state.top, y),
    }), { left: 0, top: 0 });
    let width = 0, height = 0;
    const root = this.addLayer([], this.container, containsArray(snapshot.nodes));
    if (root.canvas) {
      root.canvas.classList.add('root-plot');
      width = 470;
      height = 270;
    }
    for (const object of snapshot.nodes) {
      if (object.type < 0) continue;
      const node = this.makeNode(object);
      const { x, y } = boxOrigin(object);
      node.style.left = `${x - bounds.left}px`;
      node.style.top = `${y - bounds.top}px`;
      this.container.append(node);
      this.elements.set(object.id, node);
      width = Math.max(width, node.offsetLeft + node.offsetWidth);
      height = Math.max(height, node.offsetTop + node.offsetHeight);
    }
    this.bounds = bounds;
    this.minimum = { width: width + 56, height: height + 48 };
    this.zoom = snapshot.zoom;
    this.sceneExtent = undefined;
    this.select(undefined);
    if (this.draft?.object) {
      const object = snapshot.nodes.find(({ objectId }) => objectId === this.draft.object.objectId);
      if (object) {
        this.draft.object = object;
        this.select(object.id);
        this.draft.bindBox();
        this.draft.request();
      } else this.endDraft(this.draft);
    }
    this.sizePlane();
    this.drawCords();
  }

  pointAt(event) {
    const bounds = this.plane.getBoundingClientRect();
    return { x: Math.round(event.clientX - bounds.left + this.bounds.left),
      y: Math.round(event.clientY - bounds.top + this.bounds.top) };
  }

  putPosition(kind, point = this.pointer) {
    const graph = this.plane.parentElement;
    const offset = kind === 'graph' ? 0 : 3 * this.zoom;
    return point ? { x: point.x - offset, y: point.y - offset }
      : { x: graph.scrollLeft + this.bounds.left + 40, y: graph.scrollTop + this.bounds.top + 40 };
  }

  moveDraft(point) {
    this.draft.point = this.putPosition(this.draft.kind, point);
    this.draft.position();
  }

  beginText(object, caretPoint) {
    if (!this.edit || !this.actions.canEditText(object)) return;
    if (this.draft?.object && this.draft.object.objectId === object.objectId) {
      this.draft.input?.focus({ preventScroll: true });
      return;
    }
    if (this.draft) {
      this.commitText().then((committed) => {
        if (!committed || this.draft || !this.plane.isConnected) return;
        this.beginText(this.snapshot.nodes.find(({ objectId }) => objectId === object.objectId), caretPoint);
      });
      return;
    }
    this.select(object.id);
    this.draft = new BoxDraft(this, { object, caretPoint });
  }

  beginNew(kind, array) {
    const selected = this.snapshot.nodes[this.selected];
    const hasSource = !['text', 'cnv', 'graph'].includes(kind) && selected?.outlets > 0;
    const source = selected && boxOrigin(selected);
    const point = hasSource ? { x: source.x, y: source.y + (source.height ?? 20) + 5 * this.zoom }
      : this.putPosition(kind);
    const connection = hasSource ? { index: selected.id, expected: selected.objectId } : undefined;
    this.endDraft(this.draft);
    this.select(undefined);
    const draft = this.draft = new BoxDraft(this, { kind, point, connection, array });
    if (!draft.control) return;
    this.plane.parentElement.focus({ preventScroll: true });
    if (connection) draft.commit();
  }

  commitText() {
    return this.draft?.input ? this.draft.commit() : Promise.resolve(true);
  }

  endDraft(draft, restoreFocus = false) {
    if (!draft || this.draft !== draft) return;
    this.draft = this.draftExtent = undefined;
    draft.dispose();
    if (this.bounds) this.sizePlane();
    this.drawCords();
    if (restoreFocus) (this.elements.get(draft.object?.id) ?? this.plane.parentElement).focus({ preventScroll: true });
  }

  leaveDraft(event) {
    const draft = this.draft;
    if ((!draft?.input && !draft?.control) || draft.shell.contains(event.target) || event.button !== 0) {
      if (!draft && event.button === 0 && !event.target.closest('.pd-node') && !(this.edit && event.shiftKey)) {
        this.select(undefined);
      }
      return;
    }
    if (draft.floating) {
      this.moveDraft(this.pointAt(event));
      draft.floating = false;
      this.blockDraftClick = true;
      event.preventDefault();
      event.stopPropagation();
      if (draft.control) draft.commit();
      else draft.input.focus({ preventScroll: true });
      return;
    }
    if (draft.control) return;
    if (!draft.dirty) {
      this.endDraft(draft);
      if (!event.target.closest('.pd-node')) this.select(undefined);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.blockDraftClick = true;
    const node = event.target.closest('.pd-node[data-id]');
    const next = node && this.snapshot.nodes[Number(node.dataset.id)];
    const port = event.target.closest('.port');
    const portIndex = port && [...node.querySelectorAll(port.classList.contains('outlet') ? '.outlet' : '.inlet')].indexOf(port);
    const outlet = port?.classList.contains('outlet');
    draft.commit().then((saved) => {
      if (!saved) return;
      if (!next || !this.edit) {
        this.select(undefined);
        this.plane.parentElement.focus({ preventScroll: true });
        return;
      }
      const target = this.snapshot.nodes.find(({ objectId }) => objectId === next.objectId);
      const element = target && this.elements.get(target.id);
      if (!element) return;
      if (event.shiftKey && !port) {
        this.toggleBox(target.id);
      } else if (port) {
        const nextPort = element.querySelectorAll(outlet ? '.outlet' : '.inlet')[portIndex];
        if (nextPort) this.wire(target.id, outlet ? 'outlet' : 'inlet', portIndex, nextPort);
      } else {
        element.focus({ preventScroll: true });
        if (this.actions.canEditText(target)) {
          const bounds = element.getBoundingClientRect();
          this.beginText(target, { x: event.clientX - bounds.left, y: event.clientY - bounds.top });
        }
      }
    });
  }

  beginRegion(event) {
    if (this.endRegion) return;
    const { plane } = this;
    const pointer = event.pointerId;
    const origin = this.pointAt(event);
    const initial = this.selectedIds;
    const outline = document.createElement('div');
    outline.className = 'pd-selection-region';
    outline.setAttribute('aria-hidden', 'true');
    plane.append(outline);
    plane.parentElement.focus({ preventScroll: true });
    event.preventDefault();
    plane.setPointerCapture(pointer);
    const bounds = (next) => {
      const point = this.pointAt(next);
      return [
        Math.min(origin.x, point.x) - this.bounds.left,
        Math.min(origin.y, point.y) - this.bounds.top,
        Math.max(origin.x, point.x) - this.bounds.left,
        Math.max(origin.y, point.y) - this.bounds.top,
      ];
    };
    const move = (next) => {
      if (next.pointerId !== pointer) return;
      const [left, top, right, bottom] = bounds(next);
      Object.assign(outline.style, {
        left: `${left}px`, top: `${top}px`, width: `${right - left + 1}px`, height: `${bottom - top + 1}px`,
      });
    };
    const finish = (next) => {
      if (next.pointerId !== pointer) return;
      this.endRegion();
      if (next.type !== 'pointerup') return;
      const [left, top, right, bottom] = bounds(next);
      if (left === right && top === bottom) return;
      const selected = new Set(initial);
      for (const [id, box] of this.elements) {
        const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = box;
        const rect = this.snapshot.nodes[id].rect;
        if (right >= x && bottom >= y &&
            left <= x + (rect?.width ?? width - 1) && top <= y + (rect?.height ?? height - 1)) {
          selected.add(id);
        }
      }
      this.selectBoxes([...selected], event.shiftKey);
    };
    this.endRegion = () => {
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) plane.removeEventListener(type, finish);
      plane.removeEventListener('pointermove', move);
      outline.remove();
      this.endRegion = undefined;
      if (plane.hasPointerCapture(pointer)) plane.releasePointerCapture(pointer);
    };
    move(event);
    plane.addEventListener('pointermove', move);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) plane.addEventListener(type, finish);
  }

  addLayer(path, container, hasPlot, labelHost = container) {
    const indices = path.map(({ id }) => id);
    const layer = { path: indices, trail: path, container, hasPlot, labelHost, staticBoxes: true };
    if (hasPlot) this.attachSurface(layer);
    this.layers.set(indices.join('/'), layer);
    return layer;
  }

  sizePlane(scene, axes) {
    if (arguments.length) {
      const extent = scene && scalarSize(scene);
      this.sceneExtent = {
        width: Math.max(extent?.width ?? 0, axes?.width ?? 0) - this.bounds.left + 32,
        height: Math.max(extent?.height ?? 0, axes?.height ?? 0) - this.bounds.top + 32,
      };
    }
    const width = Math.max(this.sceneExtent?.width ?? 0, this.draftExtent?.width ?? 0);
    const height = Math.max(this.sceneExtent?.height ?? 0, this.draftExtent?.height ?? 0);
    this.plane.style.minWidth = `${Math.max(this.minimum.width, Math.min(width, 8192))}px`;
    this.plane.style.minHeight = `${Math.max(this.minimum.height, Math.min(height, 8192))}px`;
  }

  attachSurface(layer) {
    const { trail: path } = layer;
    const canvas = layer.canvas = document.createElement('canvas');
    canvas.className = 'array-plot';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', layer.hasPlot ? 'Array plot' : 'Pd data structures');
    canvas.tabIndex = -1;
    layer.container.prepend(canvas);
    canvas.addEventListener('blur', () => { layer.focusResult = undefined; });
    canvas.addEventListener('keydown', (event) => {
      const focus = layer.focusResult;
      if (!focus || this.edit || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Escape') {
        canvas.blur();
        return;
      }
      const key = event.key === 'Backspace' ? 8 : event.key === 'Enter' ? 10 :
        event.key.length === 1 ? event.key.charCodeAt(0) : 0;
      if (!key || key >= 127) return;
      event.preventDefault();
      focus.then((result) => {
        if (layer.focusResult === focus && canvas.isConnected && result?.keyboard) this.actions.scalarKey(path, key);
      });
    });
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button || !event.isPrimary || this.edit || layer.dragging) return;
      const box = canvas.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const snapshot = this.snapshot;
      const { transform } = layer;
      const sample = ({ clientX, clientY }) => [clientX - box.left, clientY - box.top];
      const arrayPointer = (phase, [x, y]) =>
        this.actions.plotPointer(path, phase, x / box.width, y / box.height, event.shiftKey, event.altKey);
      const scalarPointer = (phase, [x, y], doubleClick) =>
        this.actions.scalarPointer(path, phase, (x - transform.left) / transform.scaleX,
          (y - transform.top) / transform.scaleY, event.shiftKey, event.altKey, doubleClick);
      const begin = async (point) => {
        if (layer.hasScalars) {
          canvas.focus({ preventScroll: true });
          const last = layer.lastPointer;
          const doubleClick = last && event.timeStamp - last.time < 250 &&
            Math.hypot(point[0] - last.x, point[1] - last.y) < 3;
          layer.lastPointer = { x: point[0], y: point[1], time: event.timeStamp };
          const focus = layer.focusResult = scalarPointer(0, point, doubleClick);
          const result = await focus;
          if (!result?.keyboard && layer.focusResult === focus) layer.focusResult = undefined;
          if (result?.handled) return scalarPointer;
        }
        if (layer.hasPlot && this.snapshot === snapshot) {
          await arrayPointer(0, point);
          return arrayPointer;
        }
      };
      let point = sample(event), queued = 0;
      layer.dragging = true;
      layer.focusResult = undefined;
      const route = begin(point);
      const publish = async (phase, point) => {
        const pointer = await route;
        if (this.snapshot === snapshot) await pointer?.(phase, point);
      };
      const move = (next) => {
        point = sample(next);
        if (!queued) queued = requestAnimationFrame(() => {
          queued = 0;
          publish(1, point);
        });
      };
      const end = async (next) => {
        cancelAnimationFrame(queued);
        canvas.removeEventListener('pointermove', move);
        canvas.removeEventListener('pointerup', end);
        canvas.removeEventListener('pointercancel', end);
        await publish(2, next.type === 'pointerup' ? sample(next) : point);
        layer.dragging = false;
      };
      canvas.setPointerCapture(event.pointerId);
      canvas.addEventListener('pointermove', move);
      canvas.addEventListener('pointerup', end);
      canvas.addEventListener('pointercancel', end);
    });
  }

  visibleLayers() {
    return [...this.layers.values()].filter(({ container }) => !container.closest('.pd-graph.detached'))
      .map(({ path, canvas, hasPlot, staticBoxes }) => ({
        path, columns: hasPlot ? canvas.clientWidth : 0, staticBoxes,
        editing: this.edit && !path.length,
        selected: this.edit && !path.length ? this.selectedIds : undefined,
      }));
  }

  setOpenCanvases(canvases) {
    this.openCanvases = canvases;
    for (const box of this.container.querySelectorAll('.pd-graph[data-canvas-id]')) {
      box.classList.toggle('detached', canvases.has(Number(box.dataset.canvasId)));
    }
  }

  setEditing(enabled) {
    if (!enabled) {
      this.endRegion?.();
      this.endDraft(this.draft);
    }
    this.edit = enabled;
    this.container.classList.toggle('editing', enabled);
    if (this.snapshot) this.show(this.snapshot);
  }

  select(id) {
    this.selectBoxes(id === undefined ? [] : [id]);
  }

  selectBoxes(ids, keepCord = false) {
    const root = this.layers.get('');
    if (root && this.edit) root.staticBoxes = true;
    for (const id of this.selectedIds) this.elements.get(id)?.classList.remove('selected');
    this.selectedIds = ids;
    this.selected = ids.length === 1 ? ids[0] : undefined;
    for (const id of ids) this.elements.get(id)?.classList.add('selected');
    if (this.selectedCord && !keepCord) this.selectCord(undefined);
    else this.actions.select(this.selected);
  }

  toggleBox(id) {
    this.selectBoxes(this.selectedIds.includes(id) ? this.selectedIds.filter((index) => index !== id) : [...this.selectedIds, id], true);
  }

  selectCord(cord) {
    this.selectedCord = cord;
    this.actions.select(this.selected);
    this.drawCords();
  }

  axisLabels(layer, axes, left, top) {
    if (!axes?.x.labels.length && !axes?.y.labels.length) {
      layer.labels?.remove();
      layer.labels = layer.labelSignature = undefined;
      return;
    }
    const { clientWidth: width, clientHeight: height } = layer.canvas;
    const signature = JSON.stringify([axes, left, top, width, height]);
    if (layer.labelSignature === signature) return;
    layer.labelSignature = signature;
    if (!layer.labels) {
      layer.labels = document.createElement('div');
      layer.labels.className = 'graph-axis-labels';
      layer.labelHost.append(layer.labels);
    }
    layer.labels.replaceChildren(...graphAxisLabels(axes, width, height).map(({ text, x, y, anchor }) => {
      const label = document.createElement('span');
      label.className = `anchor-${anchor}`;
      label.textContent = text;
      label.style.left = `${left + x}px`;
      label.style.top = `${top + y}px`;
      return label;
    }));
  }

  presentation(frames) {
    for (const { path, values, plots, scalars, axes, widgets, boxes, drawing } of frames) {
      const key = path.join('/');
      const layer = this.layers.get(key);
      if (layer) {
        const selected = this.edit && !path.length ? this.selectedIds : undefined;
        if (drawing.staticBoxes && (drawing.selected === selected ||
            (selected && drawing.selected?.length === selected.length &&
             drawing.selected.every((index, i) => index === selected[i])))) layer.staticBoxes = false;
        layer.hasScalars = Boolean(scalars?.shapes.length);
        if ((layer.hasScalars || axes) && !layer.canvas) this.attachSurface(layer);
        const standalone = !path.length && !layer.hasPlot;
        if (standalone) this.sizePlane(scalars, axes);
        if (layer.canvas) {
          layer.canvas.hidden = !layer.hasPlot && !layer.hasScalars && !axes;
          layer.canvas.classList.toggle('graph-axes-only', !layer.hasPlot && !layer.hasScalars);
          const offsetX = standalone ? -this.bounds.left : 0;
          const offsetY = standalone ? -this.bounds.top : 0;
          if (standalone) {
            layer.canvas.style.left = axes ? `${offsetX}px` : '';
            layer.canvas.style.top = axes ? `${offsetY}px` : '';
            layer.canvas.style.width = axes ? `${Math.max(1, axes.width)}px` : '';
            layer.canvas.style.height = axes ? `${Math.max(1, axes.height)}px` : '';
          }
          const scale = layer.hasPlot && !path.length && scalars?.width > 0 && scalars?.height > 0;
          layer.transform = {
            left: axes ? 0 : offsetX,
            top: axes ? 0 : offsetY,
            scaleX: scale ? layer.canvas.clientWidth / scalars.width : 1,
            scaleY: scale ? layer.canvas.clientHeight / scalars.height : 1,
          };
          paintArrays(layer.canvas, plots, scalars, layer.transform, axes);
          this.axisLabels(layer, axes, offsetX, offsetY);
        }
      }
      for (const [items, surfaces] of [[widgets, this.widgetSurfaces], [boxes, this.boxSurfaces]]) {
        for (const box of items) {
          const surface = surfaces.get(key ? `${key}/${box.id}` : String(box.id));
          if (!surface) continue;
          const signature = JSON.stringify(box);
          if (surface.signature === signature) continue;
          surface.signature = signature;
          surface.drawing = box;
          const node = surface.parentElement;
          node.style.width = `${box.width + (node.nativeZoom || 1)}px`;
          node.style.height = `${box.height + (node.nativeZoom || 1)}px`;
          node.classList.toggle('native-box', Boolean(box.shapes.length));
          this.paintBox(surface);
        }
      }
      this.values(values, key);
    }
  }

  paintBox(surface) {
    const drawing = surface.drawing;
    if (!drawing) return;
    const box = surface.parentElement;
    const input = box.querySelector('.atom-input');
    if (!input) {
      paintPdBox(surface, drawing);
      return;
    }
    const valueText = drawing.shapes.find((shape) => shape.kind === 'text' && !shape.label);
    const focused = document.activeElement === input;
    const numeric = input.classList.contains('number-atom');
    const value = focused ? input.value : input.defaultValue;
    let growth = 0;
    if (valueText) {
      const left = valueText.points[0] - drawing.x;
      const top = valueText.points[1] - drawing.y + drawingTextOffset(valueText, true);
      const lineHeight = valueText.lineHeight || valueText.font;
      if (numeric) {
        const advance = valueText.advance || box.nativeZoom * 7 || 7;
        const columns = Math.min(48, value.length + Number(focused));
        growth = Math.max(0, left + columns * advance + 2 - drawing.width);
        box.style.width = `${drawing.width + growth + (box.nativeZoom || 1)}px`;
      }
      Object.assign(input.style, {
        left: `${left}px`, top: `${top}px`,
        width: `${Math.max(1, drawing.width + growth - left - 1)}px`,
        height: `${numeric ? Math.max(1, Math.min(drawing.height - top - 1, lineHeight)) : lineHeight}px`,
      });
    }
    const edge = drawing.x + drawing.width / 2;
    const shapes = drawing.shapes.flatMap(shape => {
      if (shape === valueText) return focused ? [] : [numeric ? { ...shape, text: value } : shape];
      if (growth && (shape.kind === 'line' || shape.label)) {
        return [{ ...shape, points: shape.points.map((point, i) => i % 2 === 0 && point > edge ? point + growth : point) }];
      }
      return [shape];
    });
    paintPdBox(surface, { ...drawing, width: drawing.width + growth, shapes });
  }

  values(values, path) {
    for (const [id, value] of values) {
      const key = path ? `${path}/${id}` : String(id);
      const node = this.valueElements.get(key);
      const input = node?.querySelector(':scope > .atom-input');
      if (input) {
        const numeric = input.classList.contains('number-atom');
        const changed = input.defaultValue !== value;
        if (numeric && changed) input.defaultValue = value;
        if (document.activeElement !== input) {
          input.value = value;
          const surface = this.boxSurfaces.get(key);
          if (numeric && changed && surface) this.paintBox(surface);
        }
      }
      this.controls.get(key)?.(value);
    }
  }

  queueCordPreview() {
    if (this.cordPreviewFrame !== undefined) return;
    this.cordPreviewFrame = requestAnimationFrame(() => {
      this.cordPreviewFrame = undefined;
      this.drawCords();
    });
  }

  cancelWire() {
    if (!this.wiring) return;
    const { port, pointerId } = this.wiring;
    this.wiring = undefined;
    port.classList.remove('armed');
    if (pointerId !== undefined && port.hasPointerCapture(pointerId)) port.releasePointerCapture(pointerId);
    this.drawCords();
  }

  wire(id, type, index, port, event) {
    if (type === 'outlet') {
      this.cancelWire();
      this.wiring = { id, index, port, pointerId: event?.pointerId, point: event && this.pointAt(event) };
      if (event) port.setPointerCapture(event.pointerId);
      port.classList.add('armed');
      this.actions.wiring();
      this.drawCords();
    } else if (this.wiring) {
      const { id: from, index: outlet } = this.wiring;
      const exists = this.snapshot.cords.some((cord) =>
        cord.from === from && cord.outlet === outlet && cord.to === id && cord.inlet === index);
      this.cancelWire();
      this.actions.edit('wire', [from, outlet, id, index, Number(!exists)]);
    }
  }

  prepareMove(box, object) {
    const { id } = object;
    const onEdge = (event) => {
      if (!object.rect || object.iem !== undefined || object.panel) return false;
      const bounds = box.getBoundingClientRect();
      return event.clientX >= bounds.right - 5 && event.clientY < bounds.bottom - 4;
    };
    box.tabIndex = 0;
    box.addEventListener('focus', () => this.select(id));
    box.addEventListener('pointermove', (event) => { box.classList.toggle('resize-edge', onEdge(event)); });
    box.addEventListener('pointerdown', (event) => {
      if (event.button || event.defaultPrevented || event.target.closest('.port, input')) return;
      if (event.shiftKey) {
        event.preventDefault();
        this.plane.parentElement.focus({ preventScroll: true });
        this.toggleBox(id);
        return;
      }
      const group = this.selectedIds.length > 1 && this.selectedIds.includes(id);
      if (group) {
        event.preventDefault();
        this.plane.parentElement.focus({ preventScroll: true });
      } else {
        box.focus();
        this.select(id);
      }
      box.setPointerCapture(event.pointerId);
      const x = event.clientX, y = event.clientY;
      const selected = group ? [...this.selectedIds] : [id];
      const positions = selected.map((index) => {
        const element = this.elements.get(index);
        return { element, left: element.offsetLeft, top: element.offsetTop };
      });
      const resize = !group && onEdge(event) ? new BoxDraft(this, { object, resize: true }) : undefined;
      if (resize) this.draft = resize;
      let dx = 0, dy = 0;
      const position = (dx, dy) => {
        for (const { element, left, top } of positions) {
          element.style.left = `${left + dx}px`;
          element.style.top = `${top + dy}px`;
        }
        this.drawCords();
      };
      const move = (next) => {
        if (event.pointerId !== next.pointerId) return;
        dx = Math.round(next.clientX - x);
        dy = Math.round(next.clientY - y);
        if (resize) {
          const width = next.clientX - box.getBoundingClientRect().left;
          const columns = Math.max(1, Math.min(32767, Math.floor(width / object.rect.characterWidth)));
          if (columns !== resize.columns) {
            resize.columns = columns;
            resize.request();
          }
        } else {
          position(dx, dy);
        }
      };
      const end = async (next) => {
        if (event.pointerId !== next.pointerId) return;
        box.removeEventListener('pointermove', move);
        box.removeEventListener('pointerup', end);
        box.removeEventListener('pointercancel', end);
        box.removeEventListener('lostpointercapture', end);
        if (resize) this.endDraft(resize);
        if (next.type === 'pointerup' && (dx || dy)) {
          if (resize) await this.actions.edit('width', [id, resize.columns, object.objectId]);
          else {
            const moved = await this.actions.edit(group ? 'move-selection' : 'move', [
              group ? selected : id, Math.round(dx / this.zoom), Math.round(dy / this.zoom),
            ]);
            if (!moved) position(0, 0);
          }
        } else {
          position(0, 0);
        }
        if (!group && !resize && !dx && !dy && next.type === 'pointerup' && !next.shiftKey) {
          const item = this.snapshot.nodes.find(({ objectId }) => objectId === object.objectId);
          if (item?.iem === undefined && !item?.panel && this.actions.canEditText(item) && !this.draft) {
            const bounds = box.getBoundingClientRect();
            this.beginText(item, { x: next.clientX - bounds.left, y: next.clientY - bounds.top });
          }
        }
      };
      box.addEventListener('pointermove', move);
      box.addEventListener('pointerup', end);
      box.addEventListener('pointercancel', end);
      box.addEventListener('lostpointercapture', end);
    });
  }

  addAtomInput(box, object, path, editable) {
    const { id, atom, text } = object;
    const numeric = atom === 'floatatom';
    const input = document.createElement('input');
    input.className = numeric ? 'atom-input number-atom' : 'atom-input';
    if (numeric) input.inputMode = 'decimal';
    input.defaultValue = input.value = text;
    const description = numeric ? 'Number box' : atom === 'listbox' ? 'List box' : 'Symbol box';
    input.setAttribute('aria-label', `${description} ${id + 1}`);
    const surface = this.boxSurfaces.get(boxKey(path, id));
    const repaint = () => { if (surface) this.paintBox(surface); };
    let originalValue = '';
    const readNumber = () => {
      const text = input.value.trim();
      const number = Number(text);
      return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) && Number.isFinite(number) ? number : undefined;
    };
    input.addEventListener('focus', () => {
      originalValue = input.value;
      if (numeric) input.select();
      repaint();
    });
    input.addEventListener('blur', () => {
      if (numeric && input.value !== originalValue) {
        const value = readNumber();
        if (value === undefined) input.value = input.defaultValue;
        else this.actions.float(id, value, path);
      }
      input.setCustomValidity('');
      if (editable) input.hidden = true;
      repaint();
    });
    input.addEventListener('keydown', (event) => {
      const cancel = event.key === 'Escape' && numeric;
      if (!cancel && event.key !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      if (cancel) input.value = originalValue = input.defaultValue;
      else if (numeric) {
        const value = readNumber();
        if (value === undefined) {
          input.setCustomValidity('Enter one number. Use Put → Message for lists or comma-separated messages.');
          input.reportValidity();
          return;
        }
        this.actions.float(id, value, path);
        originalValue = input.value;
      }
      input.blur();
      if (editable) box.focus({ preventScroll: true });
    });
    if (numeric) input.addEventListener('input', () => {
      input.setCustomValidity('');
      repaint();
    });
    else input.addEventListener('change', () => this.actions.atom(id, input.value, path));
    if (editable) {
      input.hidden = true;
      box.title = 'Select the number box and type a value, or double-click to edit it.';
      const begin = (event, firstCharacter) => {
        event.preventDefault();
        input.value = input.defaultValue;
        input.hidden = false;
        input.focus({ preventScroll: true });
        if (firstCharacter !== undefined) {
          input.value = firstCharacter;
          input.setSelectionRange(1, 1);
          repaint();
        }
      };
      box.addEventListener('pointerdown', (event) => {
        if (event.button === 0 && (event.ctrlKey || event.metaKey) &&
            !event.target.closest('.port, input')) begin(event);
      });
      box.addEventListener('dblclick', (event) => {
        if (!event.target.closest('.port, input')) begin(event);
      });
      box.addEventListener('keydown', (event) => {
        if (event.target !== box || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === 'Enter') begin(event);
        else if (/^[0-9.+-]$/.test(event.key)) begin(event, event.key);
      });
    } else if (numeric || atom === 'listbox') {
      this.bindWidgetPointer(box, input, id, path, 'atom');
    }
    box.append(input);
  }

  makeNode(object, path = []) {
    const { id, name, type, text, inlets, outlets, subpatch, iem, atom, panel, rect } = object;
    const key = boxKey(path, id);
    const root = !path.length;
    const editable = this.edit && root;
    const box = document.createElement('div');
    box.className = 'pd-node';
    box.dataset.id = id;
    this.valueElements.set(key, box);
    if (type === 0) box.classList.add('comment');
    if (type === 2) box.classList.add('message');
    if (type === 3) box.classList.add('atom');
    if (name === 'text' && type === 1) box.classList.add('unresolved');
    if (rect) {
      box.style.width = `${rect.width + rect.zoom}px`;
      box.style.height = `${rect.height + rect.zoom}px`;
      box.style.fontSize = `${rect.font}px`;
      box.style.lineHeight = `${rect.lineHeight}px`;
      box.style.setProperty('--port-width', `${7 * rect.zoom}px`);
      box.nativeZoom = rect.zoom;
    }
    const label = document.createElement('span');
    label.textContent = text || name;
    label.className = 'pd-box-label';
    box.setAttribute('aria-label', text || name);
    if (panel) this.makePanel(box, object, path, editable);
    else if (iem !== undefined) this.makeWidget(box, object, path, this.edit);
    else if (rect) this.attachBoxSurface(box, this.boxSurfaces, key);
    if (subpatch) {
      box.addEventListener('contextmenu', (event) => {
        if (event.target.closest('.pd-node') !== box) return;
        event.preventDefault();
        event.stopPropagation();
        this.actions.graphMenu(object, path, event);
      });
    }
    if (editable) {
      if (!panel && iem === undefined) box.append(label);
      if (atom === 'floatatom') this.addAtomInput(box, object, path, true);
      addPorts(box, inlets, 'inlet', true, (index, port) => this.wire(id, 'inlet', index, port));
      addPorts(box, outlets, 'outlet', true, (index, port, event) => this.wire(id, 'outlet', index, port, event));
      this.prepareMove(box, object);
      return box;
    }
    if (iem !== undefined) return box;
    if (panel) {
      if (root) {
        addPorts(box, inlets, 'inlet');
        addPorts(box, outlets, 'outlet');
      }
      return box;
    }
    if (type === 0) {
      box.append(label);
      return box;
    }
    if (type === 3) {
      this.addAtomInput(box, object, path, false);
    } else if (type === 2 || subpatch) {
      const button = document.createElement('button');
      button.className = 'node-button';
      box.classList.add(type === 2 ? 'message' : 'subpatch');
      button.append(label);
      button.addEventListener('click', () => subpatch ? this.actions.open(id, text, path) : this.actions.click(id, path));
      box.append(button);
    } else {
      box.append(label);
    }
    if (root) {
      addPorts(box, inlets, 'inlet');
      addPorts(box, outlets, 'outlet');
    }
    return box;
  }

  makePanel(box, object, path, editable) {
    const { panel, id, text, canvasId } = object;
    box.classList.add('pd-graph');
    box.dataset.canvasId = canvasId;
    box.classList.toggle('detached', this.openCanvases?.has(canvasId) ?? false);
    box.style.width = `${Math.max(panel.width, 1)}px`;
    box.style.height = `${Math.max(panel.height, 1)}px`;
    const contents = document.createElement('div');
    contents.className = 'pd-graph-contents';
    contents.inert = editable;
    const next = [...path, { id, label: text || 'Graph' }];
    this.addLayer(next, contents, containsArray(panel.nodes), box);
    for (const child of panel.nodes) {
      if (child.type < 0) continue;
      const node = this.makeNode(child, next);
      const { x, y } = boxOrigin(child);
      Object.assign(node.style, { left: `${x}px`, top: `${y}px` });
      contents.append(node);
    }
    box.append(contents);
    if (panel.label) {
      const label = document.createElement('span');
      label.className = 'graph-label';
      label.textContent = text;
      box.append(label);
    }
    function bareGraph(event) {
      return event.target.closest('.pd-node') === box;
    }
    box.addEventListener('dblclick', (event) => {
      if (!editable && bareGraph(event)) this.actions.open(id, text || 'Graph', path);
    });
    const button = document.createElement('button');
    button.className = 'graph-open';
    button.textContent = 'Open';
    button.setAttribute('aria-label', `Open ${text || 'graph'}`);
    button.disabled = editable;
    button.addEventListener('click', () => this.actions.open(id, text || 'Graph', path));
    box.append(button);
  }

  attachBoxSurface(box, surfaces, key) {
    const surface = document.createElement('canvas');
    surface.className = 'pd-object-drawing';
    surface.setAttribute('aria-hidden', 'true');
    surfaces.set(key, surface);
    box.prepend(surface);
  }

  makeWidget(box, { id, name, widget, iem }, path, editing) {
    const key = boxKey(path, id);
    this.attachBoxSurface(box, this.widgetSurfaces, key);
    box.classList.add('iem-widget');
    if (name === 'cnv' || name === 'vu') {
      box.classList.add('passive-widget');
      return;
    }
    if (editing) return;
    const title = iem && iem !== 'empty' ? iem :
      names.get(name) ?? (name === 'hsl' ? 'Slider' : name === 'nbx' ? `Number box ${id + 1}` : 'Radio');
    if (name === 'hsl') {
      const { encode, decode } = sliderMapping(widget);
      const range = document.createElement('input');
      range.className = 'widget-hit widget-control';
      range.type = 'range';
      range.min = 0;
      range.max = 1;
      range.step = 0.001;
      range.setAttribute('aria-label', title);
      range.setAttribute('aria-orientation', widget.vertical ? 'vertical' : 'horizontal');
      range.addEventListener('input', () => this.actions.float(id, decode(range.valueAsNumber), path));
      box.append(range);
      this.bindWidgetPointer(box, range, id, path);
      this.controls.set(key, (value) => {
        range.value = Math.min(1, Math.max(0, encode(value)));
        range.setAttribute('aria-valuetext', String(value));
      });
    } else if (widget) {
      const { width, height, vertical, max } = widget;
      const cells = document.createElement('div');
      cells.className = 'widget-control widget-radio';
      cells.style.gridAutoFlow = vertical ? 'row' : 'column';
      cells.style.gridAutoColumns = `${width}px`;
      cells.style.gridAutoRows = `${height}px`;
      const options = [];
      for (let index = 0; index <= max; index++) {
        const button = document.createElement('button');
        button.className = 'widget-hit';
        button.setAttribute('aria-label', `${title} ${index + 1}`);
        button.setAttribute('aria-pressed', 'false');
        button.addEventListener('click', (event) => {
          if (!event.detail) this.actions.float(id, index, path);
        });
        this.bindWidgetPointer(box, button, id, path);
        options.push(button);
      }
      cells.append(...options);
      box.append(cells);
      this.controls.set(key, (value) => {
        options.forEach((button, index) => button.setAttribute('aria-pressed', String(value === index)));
      });
    } else {
      const button = document.createElement('button');
      button.className = 'widget-hit widget-control';
      button.setAttribute('aria-label', title);
      box.append(button);
      this.bindWidgetPointer(box, button, id, path, name);
      if (name === 'nbx') {
        button.setAttribute('role', 'spinbutton');
        this.controls.set(key, (value) => button.setAttribute('aria-valuenow', String(value)));
      } else {
        button.addEventListener('click', (event) => {
          if (!event.detail) this.actions.click(id, path);
        });
        if (name === 'tgl') this.controls.set(key, (value) => {
          button.setAttribute('aria-pressed', String(Boolean(value)));
        });
      }
    }
  }

  bindWidgetPointer(box, target, id, path, kind) {
    const numeric = kind === 'nbx';
    const atom = kind === 'atom';
    const send = (phase, x = 0, y = 0, shift = false, alt = false, key = 0) =>
      this.actions.widgetEvent(id, path, phase, x, y, shift, alt, key);
    let gesture, focus;
    const begin = (point, shift, alt) => {
      focus = numeric ? send(0, ...point, shift, alt) : undefined;
      if (!numeric) send(0, ...point, shift, alt);
    };
    target.addEventListener('pointerdown', (event) => {
      if (this.edit || event.button !== 0 || gesture) return;
      const bounds = box.getBoundingClientRect();
      const sample = (event) => [event.clientX - bounds.left, event.clientY - bounds.top];
      const point = sample(event);
      const active = !atom || event.altKey;
      gesture = { pointer: event.pointerId, start: point, point, sample, frame: 0, active, shift: event.shiftKey, alt: event.altKey };
      target.setPointerCapture(event.pointerId);
      if (active) {
        event.preventDefault();
        if (!atom) target.focus({ preventScroll: true });
        begin(point, event.shiftKey, event.altKey);
      } else if (target.classList.contains('number-atom') && document.activeElement !== target) {
        event.preventDefault();
        target.focus({ preventScroll: true });
      }
    });
    target.addEventListener('pointermove', (event) => {
      if (gesture?.pointer !== event.pointerId) return;
      gesture.point = gesture.sample(event);
      if (!gesture.active) {
        if (Math.abs(gesture.point[1] - gesture.start[1]) < 2) return;
        gesture.active = true;
        target.blur();
        begin(gesture.start, gesture.shift, gesture.alt);
      }
      if (!gesture.frame) gesture.frame = requestAnimationFrame(() => {
        gesture.frame = 0;
        if (target.isConnected) send(1, ...gesture.point);
      });
    });
    const end = (event) => {
      if (gesture?.pointer !== event.pointerId) return;
      cancelAnimationFrame(gesture.frame);
      const { active, sample, point: last } = gesture;
      const point = event.type === 'pointerup' ? sample(event) : last;
      gesture = undefined;
      if (active && target.isConnected) {
        send(2, ...point);
        if (atom) send(3);
      }
    };
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
    target.addEventListener('lostpointercapture', end);
    if (numeric) {
      target.addEventListener('blur', () => {
        focus = undefined;
        if (target.isConnected) send(3);
      });
      target.addEventListener('keydown', (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === 'Escape') {
          target.blur();
          return;
        }
        const code = event.key === 'Enter' ? 10 : event.key === 'Backspace' ? 8 :
          /^[0-9.eE+-]$/.test(event.key) ? event.key.charCodeAt(0) : 0;
        if (!code) return;
        event.preventDefault();
        if (!focus) {
          const point = [box.clientWidth / 2, box.clientHeight / 2];
          begin(point, false, false);
          send(2, ...point);
        }
        const active = focus;
        active.then((result) => {
          if (target.isConnected && focus === active && result?.keyboard) send(3, 0, 0, false, false, code);
        });
      });
    }
  }

  cordEndpoints(cord) {
    const from = this.elements.get(cord.from);
    const to = this.elements.get(cord.to);
    if (!from || !to) return;
    const source = boxOrigin(this.snapshot.nodes[cord.from]);
    const target = boxOrigin(this.snapshot.nodes[cord.to]);
    let x1 = from.offsetLeft + cord.x1 - source.x;
    let y1 = from.offsetTop + cord.y1 - source.y;
    let x2 = to.offsetLeft + cord.x2 - target.x;
    let y2 = to.offsetTop + cord.y2 - target.y;
    const draft = this.draft?.box;
    if (draft && this.draft.object) {
      const { id, inlets, outlets } = this.draft.object;
      const { width, height, zoom } = draft;
      const portX = (index, count) => 3 * zoom + (count > 1
        ? Math.trunc((width - 7 * zoom) * index / (count - 1)) : 0);
      if (id === cord.from) {
        x1 = draft.x - this.bounds.left + portX(cord.outlet, outlets);
        y1 = draft.y - this.bounds.top + height;
      }
      if (id === cord.to) {
        x2 = draft.x - this.bounds.left + portX(cord.inlet, inlets);
        y2 = draft.y - this.bounds.top;
      }
    }
    return [x1, y1, x2, y2];
  }

  cordAt({ x, y }) {
    x -= this.bounds.left;
    y -= this.bounds.top;
    return this.snapshot.cords.find((cord) => {
      const endpoints = this.cordEndpoints(cord);
      if (!endpoints) return false;
      const [x1, y1, x2, y2] = endpoints;
      const dx = x2 - x1, dy = y2 - y1;
      const lengthSquared = dx * dx + dy * dy;
      const projection = dx * (x - x1) + dy * (y - y1);
      const area = dx * (y - y1) - dy * (x - x1);
      return projection >= 0 && projection <= lengthSquared && area * area < 50 * lengthSquared;
    });
  }

  drawCords() {
    if (!this.snapshot || !this.plane.clientWidth || !this.plane.clientHeight) return;
    const ratio = window.devicePixelRatio || 1;
    const width = this.plane.clientWidth;
    const height = this.plane.clientHeight;
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (this.canvas.width !== pixelWidth) this.canvas.width = pixelWidth;
    if (this.canvas.height !== pixelHeight) this.canvas.height = pixelHeight;
    const context = this.canvas.getContext('2d');
    context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    context.clearRect(0, 0, width, height);
    const styles = getComputedStyle(this.plane);
    const signal = styles.getPropertyValue('--signal');
    const control = styles.getPropertyValue('--cord');
    for (const cord of this.snapshot.cords) {
      const endpoints = this.cordEndpoints(cord);
      if (!endpoints) continue;
      context.fillStyle = cord === this.selectedCord ? styles.getPropertyValue('--accent') : cord.signal ? signal : control;
      const source = boxOrigin(this.snapshot.nodes[cord.from]);
      paintTkLine(context, endpoints, (cord.signal ? 2 : 1) * (source.zoom || 1));
    }
    if (this.wiring?.point && this.wiring.port.isConnected) {
      const plane = this.plane.getBoundingClientRect();
      const marker = this.wiring.port.firstElementChild;
      const port = (marker?.offsetWidth ? marker : this.wiring.port).getBoundingClientRect();
      const { x, y } = this.wiring.point;
      context.fillStyle = styles.getPropertyValue('--accent');
      paintTkLine(context, [
        port.left + port.width / 2 - plane.left, port.bottom - plane.top,
        x - this.bounds.left, y - this.bounds.top,
      ], 2);
    }
  }
}
