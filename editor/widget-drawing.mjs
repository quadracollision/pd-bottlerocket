import { drawingTextOffset, paintScalars, prepareDrawingText } from './scalar-scene.mjs';
import { layoutTkText } from './tk-font.mjs';

export function paintPdBox(surface, { x, y, width, height, shapes }) {
  const context = surface.getContext('2d', { willReadFrequently: true });
  const deviceRatio = window.devicePixelRatio || 1;
  const textLayouts = new Map();
  let left = x, top = y, right = x + width, bottom = y + height;
  for (const shape of shapes) {
    const { points, text, font = 12, anchor = 'nw' } = shape;
    if (shape.kind === 'text') {
      if (!text) continue;
      const layout = deviceRatio === 1 && layoutTkText(shape);
      if (layout) {
        textLayouts.set(shape, layout);
        left = Math.min(left, layout.left);
        top = Math.min(top, layout.top);
        right = Math.max(right, layout.right);
        bottom = Math.max(bottom, layout.bottom);
        continue;
      }
      prepareDrawingText(context, shape);
      const [px, py] = points;
      const lines = text.split('\n');
      const width = Math.max(...lines.map((line) => context.measureText(line).width));
      const height = shape.lineHeight || font * 1.2;
      const textLeft = px - (anchor.includes('w') ? 0 : anchor.includes('e') ? width : width / 2);
      const textTop = py + drawingTextOffset(shape, true) -
        (anchor.includes('n') ? 0 : anchor.includes('s') ? height : height / 2);
      left = Math.min(left, textLeft);
      top = Math.min(top, textTop);
      right = Math.max(right, textLeft + width);
      bottom = Math.max(bottom, textTop + lines.length * height);
      continue;
    }
    const padding = (shape.width || 1) / 2;
    for (let i = 0; i < points.length; i += 2) {
      left = Math.min(left, points[i] - padding);
      top = Math.min(top, points[i + 1] - padding);
      right = Math.max(right, points[i] + padding);
      bottom = Math.max(bottom, points[i + 1] + padding);
    }
  }
  left = Math.floor(left) - 1;
  top = Math.floor(top) - 1;
  const viewWidth = Math.ceil(right) - left + 1;
  const viewHeight = Math.ceil(bottom) - top + 1;
  const ratio = Math.min(deviceRatio, 4096 / Math.max(viewWidth, viewHeight));
  const pixelsWide = Math.max(1, Math.round(viewWidth * ratio));
  const pixelsHigh = Math.max(1, Math.round(viewHeight * ratio));
  if (surface.width !== pixelsWide || surface.height !== pixelsHigh) {
    surface.width = pixelsWide;
    surface.height = pixelsHigh;
  }
  Object.assign(surface.style, {
    left: `${left - x}px`, top: `${top - y}px`, width: `${viewWidth}px`, height: `${viewHeight}px`,
  });
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, viewWidth, viewHeight);
  paintScalars(context, { x: left, y: top, shapes }, { scaleX: 1, scaleY: 1, left: 0, top: 0 }, '#000000',
    { pixelAlign: true, textLayouts });
}
