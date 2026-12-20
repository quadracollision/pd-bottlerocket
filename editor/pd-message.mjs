export function parsePdNumber(text) {
  const value = text.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

export function pdAtom(value) {
  if (typeof value === 'number' && Number.isFinite(Math.fround(value))) return value;
  if (typeof value === 'string' && !value.includes('\0')) return value;
  if (typeof value === 'boolean') return Number(value);
  throw new Error('Pd atoms must be finite float32 numbers, strings without NUL, or booleans.');
}

export function isPdReceiverName(value) {
  return typeof value === 'string' && Boolean(value.trim()) && !/[\r\n\0]/.test(value);
}

export function formatPdBoxAtom(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) {
    throw new Error('Use finite numbers or nonempty, single-line strings for Pd box arguments.');
  }
  return value.replace(/[\\$;,\s]/g, (char) => '\\' + char);
}

export function pdMessageFromValue(value) {
  if (value === null) return { selector: 'bang', atoms: [] };
  if (Array.isArray(value)) return { selector: 'list', atoms: value.map(pdAtom) };
  return { selector: typeof value === 'string' ? 'symbol' : 'float', atoms: [pdAtom(value)] };
}
