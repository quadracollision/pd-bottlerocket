function fraction({ from, to }, value) {
  return (value - from) / (to - from);
}

function drawAxisTicks(context, axis, length, cross, vertical) {
  const step = Math.abs(axis.step);
  if (!axis.major || !(step > 0) || !Number.isFinite(step)) return;
  const first = Math.ceil((Math.min(axis.from, axis.to) - axis.point) / step);
  const last = Math.floor((Math.max(axis.from, axis.to) - axis.point) / step);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) return;
  const stride = Math.max(1, Math.ceil((last - first + 1) / Math.min(length, 4096)));
  const segment = (a, b, end) => {
    if (vertical) {
      context.moveTo(b, a);
      context.lineTo(end, a);
    } else {
      context.moveTo(a, b);
      context.lineTo(a, end);
    }
  };
  for (let i = first; i <= last; i += stride) {
    const pixel = fraction(axis, axis.point + i * step) * (length - 1);
    if (!Number.isFinite(pixel)) continue;
    const tickLength = i % axis.major ? 2 : 4;
    segment(pixel, 0.5, tickLength);
    segment(pixel, cross - 0.5, cross - tickLength);
  }
}

export function paintGraphTicks(context, axes, width, height, color) {
  context.strokeStyle = color;
  context.lineWidth = 1;
  context.beginPath();
  drawAxisTicks(context, axes.x, width, height, false);
  drawAxisTicks(context, axes.y, height, width, true);
  context.stroke();
}

export function graphAxisLabels(axes, width, height) {
  const labels = [];
  for (const vertical of [false, true]) {
    const axis = vertical ? axes.y : axes.x;
    const cross = vertical ? axes.x : axes.y;
    const crossPosition = fraction(cross, axis.labelPosition);
    const anchoredHigh = axis.labelPosition > (cross.from + cross.to) / 2;
    for (const { value, text } of axis.labels) {
      const along = fraction(axis, value);
      if (!Number.isFinite(along) || !Number.isFinite(crossPosition)) continue;
      labels.push({ text, x: (vertical ? crossPosition : along) * (width - 1),
        y: (vertical ? along : crossPosition) * (height - 1),
        anchor: vertical ? (anchoredHigh ? 'left' : 'right') : (anchoredHigh ? 'bottom' : 'top') });
    }
  }
  return labels;
}
