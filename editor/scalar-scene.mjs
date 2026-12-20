import { paintTkCircle, paintTkLine, paintTkRectangle } from './tk-shapes.mjs';
import { paintTkText } from './tk-font.mjs';

const kinds = new Set(['line', 'polygon', 'rectangle', 'oval', 'text']);

function configure(shape, options) {
  for (let i = 0; i + 1 < options.length; i += 2) {
    const [key, value] = [options[i], options[i + 1]];
    switch (key) {
      case '-tags': shape.tags = Array.isArray(value) ? value : [value]; break;
      case '-fill': shape.fill = value; break;
      case '-outline': shape.outline = value; break;
      case '-width': shape.width = value; break;
      case '-smooth': shape.smooth = Boolean(value); break;
      case '-dash': shape.dashed = value === '-'; break;
      case '-capstyle': shape.cap = value === 'projecting' ? 'square' : value; break;
      case '-joinstyle': shape.join = value; break;
      case '-anchor': shape.anchor = value; break;
      case '-state': shape.hidden = value === 'hidden'; break;
      case '-text': shape.text = value; break;
      case '-font':
        shape.font = Math.abs(value[1]);
        shape.family = value[0];
        shape.weight = value[2];
        break;
    }
  }
}

export function drawingScene(textMetrics) {
  const shapes = new Set();
  const tags = new Map();
  function insert(shape) {
    shapes.add(shape);
    for (const tag of shape.tags ?? []) {
      if (!tags.has(tag)) tags.set(tag, new Set());
      tags.get(tag).add(shape);
    }
  }

  return {
    command(method, args) {
      if (method === 'pdtk_text_new') {
        const [tags, x, y, text, font, fill] = args;
        const label = tags.includes('label');
        insert({
          kind: 'text', points: [x, y], text, font: Math.abs(font), fill, tags, anchor: 'nw',
          ...(label ? { label, lineHeight: textMetrics?.lineHeight } : textMetrics),
        });
        return;
      }
      if (method === 'pdtk_text_set') {
        const [tag, text] = args;
        for (const shape of tags.get(tag) ?? []) shape.text = text;
        return;
      }
      const [command, target, ...parameters] = args;
      if (command === 'create' && kinds.has(target)) {
        const end = parameters.findIndex((parameter) => typeof parameter !== 'number');
        const size = end < 0 ? parameters.length : end;
        const shape = { kind: target, points: parameters.slice(0, size) };
        configure(shape, parameters.slice(size));
        insert(shape);
      } else if (command === 'coords') {
        for (const shape of tags.get(target) ?? []) shape.points = parameters;
      } else if (command === 'itemconfigure') {
        for (const shape of tags.get(target) ?? []) configure(shape, parameters);
      } else if (command === 'raise' || command === 'lower') {
        const moving = tags.get(target);
        if (!moving?.size) return;
        const relative = tags.get(parameters[0]);
        const current = [...shapes];
        const others = current.filter((shape) => !moving.has(shape));
        const index = command === 'raise'
          ? others.findLastIndex((shape) => relative?.has(shape))
          : others.findIndex((shape) => relative?.has(shape));
        const at = index < 0 ? (command === 'raise' ? others.length : 0) : index + Number(command === 'raise');
        shapes.clear();
        for (const shape of others.slice(0, at)) shapes.add(shape);
        for (const shape of current) if (moving.has(shape)) shapes.add(shape);
        for (const shape of others.slice(at)) shapes.add(shape);
      } else if (command === 'delete') {
        for (const shape of tags.get(target) ?? []) {
          shapes.delete(shape);
          for (const tag of shape.tags ?? []) tags.get(tag)?.delete(shape);
        }
      }
    },
    shapes() {
      return [...shapes].filter(({ points, hidden }) => !hidden && points.length >= 2 && points.every(Number.isFinite))
        .map(({ tags, ...shape }) => shape);
    },
  };
}

export function scalarSize(scene) {
  let width = 0, height = 0;
  for (const { points, text, font = 12 } of scene.shapes) {
    for (let i = 0; i < points.length; i += 2) {
      width = Math.max(width, points[i] - scene.x);
      height = Math.max(height, points[i + 1] - scene.y);
    }
    if (text) {
      const lines = text.split('\n');
      width = Math.max(width, points[0] - scene.x + Math.max(...lines.map((line) => line.length)) * font * 0.65);
      height = Math.max(height, points[1] - scene.y + lines.length * font * 1.2);
    }
  }
  return { width, height };
}

function tracePath(context, points, smooth, closed) {
  const end = points.length;
  if (smooth && end >= 6) {
    const startX = closed ? (points[end - 2] + points[0]) / 2 : points[0];
    const startY = closed ? (points[end - 1] + points[1]) / 2 : points[1];
    context.moveTo(startX, startY);
    for (let i = closed ? 0 : 2; i + 2 < end || (closed && i < end); i += 2) {
      const next = (i + 2) % end;
      context.quadraticCurveTo(points[i], points[i + 1], (points[i] + points[next]) / 2, (points[i + 1] + points[next + 1]) / 2);
    }
    if (!closed) context.lineTo(points[end - 2], points[end - 1]);
  } else {
    context.moveTo(points[0], points[1]);
    for (let i = 2; i < end; i += 2) context.lineTo(points[i], points[i + 1]);
  }
  if (closed) context.closePath();
}

const families = new Map([
  ['DejaVu Sans Mono', '"Pd Mono", "DejaVu Sans Mono", monospace'],
  ['Helvetica', 'Arial, sans-serif'],
  ['Times', '"Times New Roman", serif'],
  ['Courier', '"Courier New", monospace'],
]);

export function textFont({ font = 12, family, weight }) {
  return `${weight === 'normal' ? 400 : 700} ${font || 12}px ${families.get(family) ?? families.get('DejaVu Sans Mono')}`;
}

export function prepareDrawingText(context, shape) {
  context.font = textFont(shape);
  if ('letterSpacing' in context) {
    context.letterSpacing = '0px';
    if (shape.advance) {
      context.letterSpacing = `${shape.advance - context.measureText('M').width}px`;
    }
  }
}

export function drawingTextOffset({ anchor = 'nw', lineHeight, font = 12 }, pixelAlign) {
  if (!pixelAlign) return 0;
  if (anchor.includes('n')) return Math.max(0, (lineHeight || font) - font);
  return anchor.includes('s') ? 0 : 2;
}

export function paintScalars(context, scene, transform, foreground, { pixelAlign = false, textLayouts } = {}) {
  const { scaleX, scaleY, left, top } = transform;
  const ink = (color) => !color || color === '#000000' ? foreground : color;
  context.save();
  context.translate(left - scene.x * scaleX, top - scene.y * scaleY);
  context.scale(scaleX, scaleY);
  context.lineJoin = 'round';
  for (const shape of scene.shapes) {
    const { kind, points, text, font, fill, outline, width, smooth, anchor = 'nw',
      cap = 'butt', join = 'round', dashed, lineHeight } = shape;
    const [x, y, x2, y2] = points;
    if (kind === 'text') {
      const layout = textLayouts?.get(shape);
      if (layout && paintTkText(context, layout, ink(fill))) continue;
      prepareDrawingText(context, shape);
      context.fillStyle = ink(fill);
      context.textAlign = anchor.includes('w') ? 'left' : anchor.includes('e') ? 'right' : 'center';
      context.textBaseline = anchor.includes('n') ? 'top' : anchor.includes('s') ? 'bottom' : 'middle';
      const labelOffset = drawingTextOffset(shape, pixelAlign);
      const leading = lineHeight || (font || 12) * 1.2;
      text?.split('\n').forEach((line, index) => context.fillText(line, x, y + labelOffset + index * leading));
      continue;
    }
    if (points.length < 4) continue;
    const lineWidth = Math.max(1, width || 1);
    if (pixelAlign && Number.isInteger(lineWidth) && points.every(Number.isInteger) && !dashed) {
      if (kind === 'line' && join === 'round' && !smooth) {
        context.fillStyle = ink(fill);
        paintTkLine(context, points, lineWidth, cap);
        continue;
      }
      const border = outline || (outline === undefined && !fill) ? ink(outline) : undefined;
      if (kind === 'rectangle') {
        paintTkRectangle(context, x, y, x2, y2, lineWidth, fill, border);
        continue;
      }
      if (kind === 'polygon' && border && join === 'round' && !smooth) {
        if (fill) {
          context.beginPath();
          tracePath(context, points, false, true);
          context.fillStyle = fill;
          context.fill();
        }
        context.fillStyle = border;
        paintTkLine(context, [...points, x, y], lineWidth);
        continue;
      }
      const diameter = x2 - x;
      if (kind === 'oval' && diameter > 0 && y2 - y === diameter) {
        paintTkCircle(context, x + diameter / 2, y + diameter / 2, diameter / 2, lineWidth, fill, border);
        continue;
      }
    }
    const aligned = pixelAlign && lineWidth % 2 === 1;
    if (aligned) context.translate(0.5, 0.5);
    context.beginPath();
    if (kind === 'rectangle') context.rect(x, y, x2 - x, y2 - y);
    else if (kind === 'oval') {
      context.ellipse((x + x2) / 2, (y + y2) / 2, Math.abs(x2 - x) / 2, Math.abs(y2 - y) / 2, 0, 0, 2 * Math.PI);
    }
    else tracePath(context, points, smooth, kind === 'polygon');
    if (kind !== 'line' && fill) {
      context.fillStyle = fill;
      context.fill();
    }
    if (kind === 'line' || outline || (outline === undefined && !fill)) {
      context.lineWidth = lineWidth;
      context.strokeStyle = ink(kind === 'line' ? fill : outline);
      context.lineCap = cap;
      context.lineJoin = join;
      context.setLineDash(dashed ? [6 * lineWidth, 4 * lineWidth] : []);
      context.stroke();
    }
    if (aligned) context.translate(-0.5, -0.5);
  }
  context.restore();
}
