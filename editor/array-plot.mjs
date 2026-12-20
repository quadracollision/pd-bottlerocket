import { paintGraphTicks } from './graph-axes.mjs';
import { paintScalars } from './scalar-scene.mjs';

function traceColor(number, fallback) {
  if (number <= 0) return fallback;
  const channel = (digit) => digit >= 9 ? 255 : digit * 28;
  const red = channel(Math.floor(number / 100));
  const green = channel(Math.floor(number / 10) % 10);
  const blue = channel(number % 10);
  return `rgb(${red} ${green} ${blue})`;
}

export function paintArrays(canvas, plots, scalars, transform, axes) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 4096 / Math.max(width, height));
  const pixelWidth = Math.max(1, Math.round(width * ratio)), pixelHeight = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const style = getComputedStyle(canvas);
  const foreground = style.getPropertyValue('--signal');
  const paper = style.getPropertyValue('--paper');
  let labelY = 4;
  for (const plot of plots) {
    const { name, points, x1, x2, y1, y2 } = plot;
    if (x1 === x2 || y1 === y2) continue;
    const xPixel = (x) => (x - x1) * (width - 1) / (x2 - x1);
    const yPixel = (y) => (y - y1) * (height - 1) / (y2 - y1);
    const pen = traceColor(plot.color, foreground);
    context.lineWidth = Math.max(1, plot.width);
    context.fillStyle = context.strokeStyle = pen;
    context.lineJoin = 'round';
    context.beginPath();
    let previous;
    for (let i = 0; i < points.length; i += 2) {
      const x = xPixel(points[i]), y = yPixel(points[i + 1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        previous = undefined;
        continue;
      }
      if (plot.style === 0) {
        context.fillRect(x, y, Math.max(1, Math.abs(xPixel(points[i] + 1) - x)), context.lineWidth);
      } else if (!previous) {
        context.moveTo(x, y);
      } else if (plot.style === 2) {
        context.quadraticCurveTo(previous.x, previous.y, (previous.x + x) / 2, (previous.y + y) / 2);
      } else context.lineTo(x, y);
      previous = { x, y };
    }
    if (plot.style === 2 && previous) context.lineTo(previous.x, previous.y);
    if (plot.style !== 0) context.stroke();
    if (name) {
      context.font = '11px ui-monospace, monospace';
      context.textBaseline = 'top';
      context.fillStyle = paper;
      context.fillText(name, 5, labelY);
      labelY += 14;
    }
  }
  const labels = [];
  if (plots.length) {
    const names = plots.map(({ name }) => name).filter(Boolean);
    labels.push(names.length ? `Array plot: ${names.join(', ')}` : 'Array plot');
  }
  if (scalars?.shapes.length) {
    paintScalars(context, scalars, transform, paper);
    labels.push('Pd data structures');
  }
  if (axes) {
    paintGraphTicks(context, axes, width, height, paper);
    if (!labels.length) labels.push('Graph axes');
  }
  const label = labels.join(' and ');
  if (canvas.getAttribute('aria-label') !== label) canvas.setAttribute('aria-label', label);
}

