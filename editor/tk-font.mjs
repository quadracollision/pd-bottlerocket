let font;

export async function loadTkFont() {
  const [{ default: createFont }, response] = await Promise.all([
    import('./engine/pd-font.mjs'),
    fetch(new URL('./engine/DejaVuSansMono-Bold.ttf', import.meta.url)),
  ]);
  if (!response.ok) throw new Error('Could not load the Pd patch font.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const engine = await createFont();
  const memory = engine._malloc(bytes.length);
  if (!memory) throw new Error('Could not allocate the Pd patch font.');
  engine.HEAPU8.set(bytes, memory);
  if (!engine._pd_font_open(memory, bytes.length)) {
    engine._free(memory);
    throw new Error('Could not open the Pd patch font.');
  }
  font = { engine, sizes: new Map() };
}

function fontSize(size) {
  const { engine, sizes } = font;
  const pointer = engine._pd_font_metrics(size);
  if (!pointer) return;
  if (!sizes.has(size)) {
    const [ascent, leading] = engine.HEAP32.subarray(pointer / 4, pointer / 4 + 2);
    sizes.set(size, { ascent, leading, glyphs: new Map() });
  }
  return sizes.get(size);
}

function glyphAt(glyphs, character) {
  if (glyphs.has(character)) return glyphs.get(character);
  const { engine } = font;
  const pointer = engine._pd_font_glyph(character.codePointAt(0));
  let glyph;
  if (pointer) {
    const [left, top, width, height, pitch, pixels, advance] =
      engine.HEAP32.subarray(pointer / 4, pointer / 4 + 7);
    glyph = { left, top, width, height, pitch, advance, cover: engine.HEAPU8.slice(pixels, pixels + pitch * height) };
  }
  glyphs.set(character, glyph);
  return glyph;
}

export function layoutTkText({ text, font: size = 12, points, anchor = 'nw', family, weight, lineHeight }) {
  if (!font || !text || (family && family !== 'DejaVu Sans Mono') || weight === 'normal' ||
      !Number.isInteger(size) || size < 1 || size > 128 ||
      /[\t\r\p{Mark}\p{Bidi_Control}\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text)) return;
  const metrics = fontSize(size);
  if (!metrics) return;
  let width = 0;
  const lines = [];
  for (const line of text.split('\n')) {
    let offset = 0;
    const glyphs = [];
    for (const character of line) {
      const glyph = glyphAt(metrics.glyphs, character);
      if (!glyph) return;
      if (glyph.width && glyph.height) glyphs.push({ glyph, offset });
      offset += glyph.advance;
    }
    lines.push(glyphs);
    width = Math.max(width, offset);
  }
  const leading = lineHeight || metrics.leading;
  const height = lines.length * leading;
  const x = Math.round(points[0] - (anchor.includes('w') ? 0 : anchor.includes('e') ? width : Math.floor(width / 2)));
  const y = Math.round(points[1] - (anchor.includes('n') ? 0 : anchor.includes('s') ? height : Math.floor(height / 2)));
  const glyphs = lines.flatMap((line, i) => line.map(({ glyph, offset }) => ({
    glyph, x: x + offset + glyph.left, y: y + metrics.ascent - glyph.top + i * leading,
  })));
  let left = x, top = y, right = x + width, bottom = y + height;
  for (const { glyph, x, y } of glyphs) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + glyph.width);
    bottom = Math.max(bottom, y + glyph.height);
  }
  return { glyphs, left, top, right, bottom };
}

export function paintTkText(context, layout, color) {
  const { a, b, c, d, e, f } = context.getTransform();
  if (a !== 1 || d !== 1 || b || c || !Number.isInteger(e) || !Number.isInteger(f) ||
      !/^#[\da-f]{6}$/i.test(color)) return false;
  const left = Math.max(0, layout.left + e);
  const top = Math.max(0, layout.top + f);
  const width = Math.min(context.canvas.width, layout.right + e) - left;
  const height = Math.min(context.canvas.height, layout.bottom + f) - top;
  if (width <= 0 || height <= 0 || !layout.glyphs.length) return true;
  const ink = [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16));
  const image = context.getImageData(left, top, width, height);
  const pixels = image.data;
  for (const { glyph, x, y } of layout.glyphs) {
    const originX = x + e - left, originY = y + f - top;
    const rowEnd = Math.min(glyph.height, height - originY);
    const columnEnd = Math.min(glyph.width, width - originX);
    for (let row = Math.max(0, -originY); row < rowEnd; row++) {
      for (let col = Math.max(0, -originX); col < columnEnd; col++) {
        const sample = row * glyph.pitch + 3 * col;
        const cover = Math.max(glyph.cover[sample], glyph.cover[sample + 1], glyph.cover[sample + 2]);
        if (!cover) continue;
        const at = 4 * ((originY + row) * width + originX + col);
        const before = pixels[at + 3];
        const alpha = before + Math.round((255 - before) * cover / 255);
        // Resolve each color channel over the white patch canvas while keeping
        // the box surface transparent outside the ink and its own fills.
        for (let channel = 0; channel < 3; channel++) {
          const background = 255 - before + pixels[at + channel] * before / 255;
          const coverage = glyph.cover[sample + channel] / 255;
          const over = background + (ink[channel] - background) * coverage;
          pixels[at + channel] = (over + alpha - 255) * 255 / alpha;
        }
        pixels[at + 3] = alpha;
      }
    }
  }
  context.putImageData(image, left, top);
  return true;
}
