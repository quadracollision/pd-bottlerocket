// Tk's X11 canvas paints solid geometry by sampling at integer coordinates.
// Each polygon span includes its top and left edges and excludes the others.
const pixel = (coordinate) => Math.ceil(coordinate - 1e-8);

function appendSegment(context, x1, y1, x2, y2, radius, startCap, endCap, top, bottom) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (!length) return;
  const sx = radius * dx / length;
  const sy = radius * dy / length;
  if (startCap) {
    x1 -= sx;
    y1 -= sy;
  }
  if (endCap) {
    x2 += sx;
    y2 += sy;
  }
  if (!dy || !dx) {
    const left = pixel(Math.min(x1, x2) - Math.abs(sy));
    const right = pixel(Math.max(x1, x2) + Math.abs(sy));
    const first = pixel(Math.min(y1, y2) - Math.abs(sx));
    const end = pixel(Math.max(y1, y2) + Math.abs(sx));
    context.rect(left, first, right - left, end - first);
    return;
  }
  const xs = [x1 - sy, x2 - sy, x2 + sy, x1 + sy];
  const ys = [y1 + sx, y2 + sx, y2 - sx, y1 - sx];
  const edges = ys.map((y, index) => {
    const next = (index + 1) % 4;
    return {
      x: xs[index], y, slope: (xs[next] - xs[index]) / (ys[next] - y),
      top: pixel(Math.min(y, ys[next])), bottom: pixel(Math.max(y, ys[next])),
    };
  });
  const first = Math.max(top, pixel(Math.min(...ys)));
  const end = Math.min(bottom, pixel(Math.max(...ys)));
  for (let row = first; row < end; row++) {
    let left = Infinity, right = -Infinity;
    for (const edge of edges) {
      if (row < edge.top || row >= edge.bottom) continue;
      const x = pixel(edge.x + (row - edge.y) * edge.slope);
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
    if (left < right) context.rect(left, row, right - left, 1);
  }
}

function appendDisk(context, x, y, radius) {
  for (let row = pixel(y - radius); row < pixel(y + radius); row++) {
    const half = Math.sqrt(radius * radius - (row - y) ** 2);
    const left = pixel(x - half), right = pixel(x + half);
    if (left < right) context.rect(left, row, right - left, 1);
    else if (half === 0 && Number.isInteger(x)) context.rect(x, row, 1, 1);
  }
}

export function paintTkCircle(context, x, y, radius, width, fill, outline) {
  if (fill) {
    context.fillStyle = fill;
    context.beginPath();
    appendDisk(context, x, y, radius);
    context.fill();
  }
  if (outline) {
    context.fillStyle = outline;
    context.beginPath();
    appendDisk(context, x, y, radius + width / 2);
    if (radius > width / 2) appendDisk(context, x, y, radius - width / 2);
    context.fill('evenodd');
  }
}

export function paintTkRectangle(context, x1, y1, x2, y2, width, fill, outline) {
  const x = Math.min(x1, x2), y = Math.min(y1, y2);
  const w = Math.max(1, Math.abs(x2 - x1)), h = Math.max(1, Math.abs(y2 - y1));
  if (fill) {
    context.fillStyle = fill;
    context.fillRect(x, y, w, h);
  }
  if (outline) {
    const outset = Math.floor(width / 2);
    const inset = Math.ceil(width / 2);
    context.fillStyle = outline;
    context.beginPath();
    context.rect(x - outset, y - outset, w + width, h + width);
    if (w > width && h > width) context.rect(x + inset, y + inset, w - width, h - width);
    context.fill('evenodd');
  }
}

export function paintTkLine(context, points, width, cap = 'butt') {
  const transform = context.getTransform();
  const top = Math.floor(-transform.f / transform.d);
  const bottom = Math.ceil((context.canvas.height - transform.f) / transform.d);
  const radius = width / 2;
  let vertices = points;
  if (points.length > 4) {
    vertices = points.slice(0, 2);
    for (let i = 2; i < points.length; i += 2) {
      if (points[i] !== vertices.at(-2) || points[i + 1] !== vertices.at(-1)) {
        vertices.push(points[i], points[i + 1]);
      }
    }
  }
  const [x, y] = vertices;
  const last = vertices.length - 2;
  const sameEndpoint = x === vertices[last] && y === vertices[last + 1];
  const closed = sameEndpoint && last > 2;
  const square = cap === 'square' && !closed;
  context.beginPath();
  for (let i = 0; i < last; i += 2) {
    appendSegment(context, vertices[i], vertices[i + 1], vertices[i + 2], vertices[i + 3],
      radius, square && i === 0, square && i === last - 2, top, bottom);
  }
  for (let i = 2; i < last; i += 2) appendDisk(context, vertices[i], vertices[i + 1], radius);
  if (closed || cap === 'round') appendDisk(context, x, y, radius);
  if (cap === 'round' && !sameEndpoint) {
    appendDisk(context, vertices[last], vertices[last + 1], radius);
  }
  if (square && sameEndpoint) {
    context.rect(pixel(x - radius), pixel(y - radius), width, width);
  }
  context.fill();
}
