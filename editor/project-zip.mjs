const utf8 = new TextEncoder();
const zipNames = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ (byte & 1 ? 0xedb88320 : 0);
  return byte;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function header(size, name, fields) {
  const bytes = new Uint8Array(size + name.length);
  const view = new DataView(bytes.buffer);
  for (const [offset, value, width] of fields) {
    if (width === 4) view.setUint32(offset, value, true);
    else view.setUint16(offset, value, true);
  }
  bytes.set(name, size);
  return bytes;
}

export function projectZip(files) {
  const locals = [], directory = [];
  let offset = 0, directorySize = 0;
  for (const [path, contents] of files) {
    const name = utf8.encode(path);
    const bytes = typeof contents === 'string' ? utf8.encode(contents) : contents;
    if (name.length > 0xffff || offset + bytes.length + 30 + name.length > 0xffffffff) {
      throw new Error('The project file is too large for a standard ZIP archive.');
    }
    const crc = crc32(bytes);
    const local = header(30, name, [
      [0, 0x04034b50, 4], [4, 20], [6, 0x0800], [12, 0x0021],
      [14, crc, 4], [18, bytes.length, 4], [22, bytes.length, 4], [26, name.length],
    ]);
    const central = header(46, name, [
      [0, 0x02014b50, 4], [4, 20], [6, 20], [8, 0x0800], [14, 0x0021],
      [16, crc, 4], [20, bytes.length, 4], [24, bytes.length, 4], [28, name.length], [42, offset, 4],
    ]);
    locals.push(local, bytes);
    directory.push(central);
    offset += local.length + bytes.length;
    directorySize += central.length;
  }
  if (directory.length >= 0xffff || offset + directorySize >= 0xffffffff) {
    throw new Error('The project has exceeded standard ZIP limits.');
  }
  const end = header(22, new Uint8Array(), [
    [0, 0x06054b50, 4], [8, directory.length], [10, directory.length], [12, directorySize, 4], [16, offset, 4],
  ]);
  return new Blob([...locals, ...directory, end], { type: 'application/zip' });
}

async function inflateZipEntry(bytes, size) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > size) {
      await reader.cancel();
      throw new Error('Uncompressed size exceeds the ZIP entry size.');
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export async function readProjectZip(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const short = (at) => view.getUint16(at, true);
  const word = (at) => view.getUint32(at, true);
  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 0xffff);
  for (; end >= earliest; end--) {
    if (word(end) === 0x06054b50 && end + 22 + short(end + 20) === bytes.length) break;
  }
  if (end < earliest) throw new Error('The ZIP archive has no end-of-directory record.');
  const count = short(end + 10);
  const directory = word(end + 16);
  if (short(end + 4) || short(end + 6) || short(end + 8) !== count) {
    throw new Error('Split ZIP archives are unsupported.');
  }
  if (count === 0xffff || directory + word(end + 12) !== end) {
    throw new Error('Expected a standard ZIP directory.');
  }
  const files = new Map();
  let position = directory;
  for (let index = 0; index < count; index++) {
    if (position + 46 > end || word(position) !== 0x02014b50) throw new Error('Invalid ZIP directory entry.');
    const flags = short(position + 8), method = short(position + 10), checksum = word(position + 16);
    const compressedSize = word(position + 20), size = word(position + 24), nameLength = short(position + 28);
    const local = word(position + 42);
    const next = position + 46 + nameLength + short(position + 30) + short(position + 32);
    if (next > end || local + 30 > directory || short(position + 34) || word(local) !== 0x04034b50) {
      throw new Error('Invalid ZIP file entry.');
    }
    const nameBytes = bytes.subarray(position + 46, position + 46 + nameLength);
    const name = zipNames.decode(nameBytes);
    position = next;
    const folder = name.endsWith('/');
    const path = folder ? name.slice(0, -1) : name;
    if (/^[a-z]:/i.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..' || /[\\\0]/.test(part))) {
      throw new Error(`Invalid ZIP project path ${JSON.stringify(name)}.`);
    }
    if (flags & ~0x080e || (method !== 0 && method !== 8)) {
      throw new Error(`Unsupported ZIP compression or flags for ${path}.`);
    }
    const dataStart = local + 30 + short(local + 26) + short(local + 28);
    const dataEnd = dataStart + compressedSize;
    if (short(local + 6) !== flags || short(local + 8) !== method || short(local + 26) !== nameLength ||
        dataEnd > directory || nameBytes.some((byte, i) => byte !== bytes[local + 30 + i])) {
      throw new Error(`Invalid ZIP file header for ${path}.`);
    }
    if (files.has(path)) throw new Error(`Duplicate ZIP project path ${path}.`);
    const compressed = bytes.subarray(dataStart, dataEnd);
    const contents = method === 0 ? compressed : await inflateZipEntry(compressed, size);
    if (contents.length !== size || crc32(contents) !== checksum) {
      throw new Error(`Invalid ZIP data for ${path}.`);
    }
    if (!folder) files.set(path, method === 0 ? contents.slice() : contents);
  }
  if (position !== end) throw new Error('ZIP directory entries do not match the directory size.');
  return files;
}
