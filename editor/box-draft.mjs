import { putItems } from './pd-put.mjs';
import { paintPdBox } from './widget-drawing.mjs';

function textRows(raw, wrapped) {
  let index = 0;
  return wrapped.split('\n').map((line, i, lines) => {
    const text = line.slice(0, raw.length - index);
    const start = index;
    const end = index += text.length;
    if (i + 1 < lines.length && (raw[index] === ' ' || raw[index] === '\n')) index++;
    const offsets = [start];
    for (const character of text) offsets.push(offsets.at(-1) + character.length);
    return { start, end, text, offsets };
  });
}

function caretAt(rows, index) {
  const row = Math.max(0, rows.findLastIndex(({ start }) => start <= index));
  const column = rows[row].offsets.findLastIndex((offset) => offset <= index);
  return { row, column: Math.max(0, column) };
}

export class BoxDraft {
  constructor(view, { object, kind, point, connection, array, caretPoint, resize = false }) {
    Object.assign(this, { view, object, kind, point, connection, array, caretPoint, resize });
    const item = putItems.get(kind);
    this.control = Boolean(item && item.textType === undefined);
    this.columns = -1;
    this.commitOnReturn = object?.type === 1 || object?.type === 2 || kind === 'obj' || kind === 'msg';
    this.floating = !object && !connection;
    this.shell = document.createElement('div');
    this.shell.className = 'pd-box-draft';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pd-object-drawing';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.shell.append(this.canvas);
    view.plane.append(this.shell);
    this.original = object?.text ?? (kind === 'text' ? 'comment' : '');
    if (!resize && !this.control) this.attachInput();
    this.request();
  }

  attachInput() {
    const input = this.input = document.createElement('textarea');
    this.caret = document.createElement('span');
    this.caret.className = 'pd-draft-caret';
    this.caret.hidden = true;
    this.caret.setAttribute('aria-hidden', 'true');
    this.shell.append(this.caret);
    const name = this.object?.type === 2 || this.kind === 'msg' ? 'Message' :
      this.object?.type === 0 || this.kind === 'text' ? 'Comment' : 'Object';
    input.setAttribute('aria-label', `${name} text`);
    input.spellcheck = false;
    input.autocapitalize = 'off';
    input.wrap = 'off';
    input.value = this.original;
    this.shell.append(input);
    input.addEventListener('input', () => {
      this.error?.remove();
      this.revealCaret = true;
      this.request();
    });
    for (const event of ['select', 'selectionchange', 'focus', 'blur', 'keyup']) {
      input.addEventListener(event, () => this.paint());
    }
    input.addEventListener('keydown', (event) => this.key(event));
    this.bindSelection();
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }

  indexAt(x, y) {
    const row = Math.max(0, Math.min(this.rows.length - 1, Math.floor((y - this.textY) / this.leading)));
    const column = Math.max(0, Math.min(this.rows[row].offsets.length - 1, Math.round((x - this.textX) / this.advance)));
    return this.rows[row].offsets[column];
  }

  bindSelection() {
    const { input } = this;
    let anchor, pointer;
    const indexAt = (event) => {
      const { left, top } = this.shell.getBoundingClientRect();
      return this.indexAt(event.clientX - left, event.clientY - top);
    };
    const endSelection = (event) => {
      if (event.pointerId !== pointer) return;
      pointer = undefined;
      if (input.hasPointerCapture(event.pointerId)) input.releasePointerCapture(event.pointerId);
    };
    const range = (end) => {
      input.setSelectionRange(Math.min(anchor, end), Math.max(anchor, end), end < anchor ? 'backward' : 'forward');
      this.paint();
    };
    input.addEventListener('pointerdown', (event) => {
      if (event.button || !this.rows || this.finishing || event.pointerType !== 'mouse') return;
      event.preventDefault();
      if (this.floating) {
        this.floating = false;
        return;
      }
      input.focus({ preventScroll: true });
      const index = indexAt(event);
      anchor = event.shiftKey
        ? (input.selectionDirection === 'backward' ? input.selectionEnd : input.selectionStart)
        : index;
      pointer = event.pointerId;
      input.setPointerCapture(pointer);
      range(index);
    });
    input.addEventListener('pointermove', (event) => {
      if (event.pointerId !== pointer) return;
      if (!(event.buttons & 1)) endSelection(event);
      else if (this.rows) range(indexAt(event));
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      input.addEventListener(event, endSelection);
    }
    input.addEventListener('dblclick', (event) => {
      if (!this.rows) return;
      const index = indexAt(event);
      const before = input.value.slice(0, index).match(/\S*$/)[0].length;
      const after = input.value.slice(index).match(/^\S*/)[0].length;
      input.setSelectionRange(index - before, index + after);
      this.paint();
    });
  }

  key(event) {
    event.stopPropagation();
    if (event.isComposing || this.finishing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.view.endDraft(this, true);
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || (this.commitOnReturn && !event.shiftKey))) {
      event.preventDefault();
      this.commit();
      return;
    }
    const key = event.key;
    if (!this.rows || event.ctrlKey || event.metaKey || event.altKey ||
        !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const { input, rows } = this;
    const backward = input.selectionDirection === 'backward';
    const anchor = backward ? input.selectionEnd : input.selectionStart;
    const { row, column } = caretAt(rows, backward ? input.selectionStart : input.selectionEnd);
    const target = Math.max(0, Math.min(rows.length - 1, row + Number(key === 'ArrowDown') - Number(key === 'ArrowUp')));
    const offsets = rows[target].offsets;
    const next = key === 'Home' ? offsets[0] : key === 'End' ? offsets.at(-1) : offsets[Math.min(column, offsets.length - 1)];
    const start = event.shiftKey ? anchor : next;
    input.setSelectionRange(Math.min(start, next), Math.max(start, next), next < start ? 'backward' : 'forward');
    this.paint();
  }

  request() {
    this.rows = undefined;
    if (this.frame) return;
    this.frame = requestAnimationFrame(async () => {
      this.frame = 0;
      const raw = this.input?.value ?? null;
      const columns = this.columns;
      const object = this.object;
      const ticket = this.ticket = (this.ticket ?? 0) + 1;
      try {
        const box = await this.view.actions.preview({
          index: object?.id,
          expected: object?.objectId,
          kind: this.control ? this.kind : undefined,
          type: putItems.get(this.kind)?.textType ?? 1,
          // Pd omits the final empty row. Give it a space for preview only
          // so the row and its caret are visible before the next keystroke.
          columns, text: raw?.endsWith('\n') ? raw + ' ' : raw,
        });
        if (!box || this.view.draft !== this || ticket !== this.ticket || this.object !== object ||
            raw !== (this.input?.value ?? null) || columns !== this.columns) return;
        this.box = box;
        this.renderedText = raw;
        this.bindBox();
        const label = box.shapes.find((shape) => shape.kind === 'text' && !shape.label);
        if (this.input && label) {
          this.rows = textRows(raw, label.text);
          this.label = label;
          this.textX = label.points[0] - box.x;
          this.textY = label.points[1] - box.y;
          this.advance = label.advance;
          this.leading = label.lineHeight;
          const point = this.caretPoint;
          this.caretPoint = undefined;
          if (point && raw === this.original && this.input.selectionStart === raw.length &&
              this.input.selectionEnd === raw.length) {
            const index = this.indexAt(point.x, point.y);
            this.input.setSelectionRange(index, index);
          }
        }
        this.paint();
        if (this.revealCaret) {
          this.revealCaret = false;
          this.scrollCaretIntoView();
        }
      } catch (error) {
        if (this.view.draft === this) this.showError(error.message);
      }
    });
  }

  bindBox() {
    if (this.object && this.box) this.view.elements.get(this.object.id)?.classList.add('draft-covered');
  }

  position() {
    if (!this.box) return;
    const { x, y, width, height, zoom } = this.box;
    const left = x + (this.point?.x ?? 0) - this.view.bounds.left;
    const top = y + (this.point?.y ?? 0) - this.view.bounds.top;
    Object.assign(this.shell.style, {
      left: `${left}px`, top: `${top}px`, width: `${width + zoom}px`, height: `${height + zoom}px`,
    });
    this.view.draftExtent = { width: left + width + 56, height: top + height + 48 };
    this.view.sizePlane();
    this.view.drawCords();
  }

  scrollCaretIntoView() {
    if (!this.caret || this.caret.hidden) return;
    const graph = this.view.plane.parentElement;
    const viewport = graph.getBoundingClientRect();
    const caret = this.caret.getBoundingClientRect();
    const left = viewport.left + graph.clientLeft + 4;
    const top = viewport.top + graph.clientTop + 4;
    const right = viewport.left + graph.clientLeft + graph.clientWidth - 4;
    const bottom = viewport.top + graph.clientTop + graph.clientHeight - 4;
    graph.scrollBy({
      left: caret.right > right ? caret.right - right : Math.min(0, caret.left - left),
      top: caret.bottom > bottom ? caret.bottom - bottom : Math.min(0, caret.top - top),
      behavior: 'instant',
    });
  }

  paint() {
    // Keep the text and caret from the same Pd layout while the next one is pending.
    if (!this.box || (this.input && this.input.value !== this.renderedText)) return;
    const { input, box, rows, label } = this;
    let shapes = box.shapes;
    if (input && rows && label) {
      shapes = box.shapes.filter((shape) => shape !== label);
      const focused = document.activeElement === input;
      const { selectionStart, selectionEnd } = input;
      const activeRange = focused && selectionStart !== selectionEnd;
      const [x, y] = label.points;
      for (const [row, line] of rows.entries()) {
        const origin = y + row * this.leading;
        if (!activeRange || selectionEnd <= line.start || selectionStart >= line.end) {
          shapes.push({ ...label, text: line.text, points: [x, origin] });
          continue;
        }
        const first = Math.max(0, selectionStart - line.start);
        const end = Math.min(line.text.length, selectionEnd - line.start);
        const left = x + Array.from(line.text.slice(0, first)).length * this.advance;
        const right = left + Array.from(line.text.slice(first, end)).length * this.advance;
        shapes.push({ kind: 'rectangle', points: [left - 1, origin, right + 1, origin + this.leading],
          fill: '#c3c3c3', outline: '' });
        shapes.push({ ...label, text: line.text.slice(0, first), points: [x, origin] });
        shapes.push({ ...label, text: line.text.slice(first, end), points: [left, origin], fill: '#000000' });
        shapes.push({ ...label, text: line.text.slice(end), points: [right, origin] });
      }
      this.caret.hidden = !focused || activeRange;
      if (!this.caret.hidden) {
        const { row, column } = caretAt(rows, selectionStart);
        const left = this.textX + column * this.advance, top = this.textY + row * this.leading;
        Object.assign(this.caret.style, { left: `${left}px`, top: `${top}px`, height: `${this.leading}px` });
      }
    }
    paintPdBox(this.canvas, { ...box, shapes });
    this.position();
  }

  get dirty() {
    return this.object ? this.input?.value !== this.original : Boolean(this.input?.value);
  }

  showError(message) {
    if (!this.error) {
      this.error = document.createElement('div');
      this.error.className = 'pd-draft-error';
      this.error.setAttribute('role', 'alert');
    }
    this.error.textContent = message;
    this.shell.append(this.error);
  }

  commit() {
    if (this.pending) return this.pending;
    const { view, object, input } = this;
    if (!input && !this.control) return Promise.resolve(true);
    if (input && !this.dirty) {
      view.endDraft(this);
      return Promise.resolve(true);
    }
    this.finishing = true;
    if (input) input.readOnly = true;
    const zoom = this.box?.zoom ?? view.zoom;
    const x = Math.round(this.point?.x / zoom), y = Math.round(this.point?.y / zoom);
    const edit = object ? ['text', [object.id, input.value, object.objectId]]
      : this.array ? ['create-array', [x, y, this.array]]
      : ['create', [this.kind, x, y, input?.value ?? '', this.connection]];
    this.pending = (async () => {
      try {
        if (!await view.actions.commitDraft(...edit)) return false;
        view.endDraft(this);
        return true;
      } catch (error) {
        this.showError(error.message);
        return false;
      } finally {
        this.finishing = false;
        if (input) input.readOnly = false;
        this.pending = undefined;
        if (view.draft === this) (input ?? view.plane.parentElement).focus({ preventScroll: true });
      }
    })();
    return this.pending;
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    if (this.object) this.view.elements.get(this.object.id)?.classList.remove('draft-covered');
    this.shell.remove();
  }
}
