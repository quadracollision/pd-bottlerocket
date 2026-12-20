export function encodeWave({ sampleRate, frames, channels }) {
  if (!Array.isArray(channels) || !channels.length || !Number.isSafeInteger(frames) || frames < 0 ||
      channels.some((channel) => Object.prototype.toString.call(channel) !== '[object Float32Array]' || channel.length !== frames)) {
    throw new Error('WAV output needs equally sized Float32Array channels.');
  }
  const blockAlign = channels.length * Float32Array.BYTES_PER_ELEMENT;
  const headerSize = 80;
  const byteLength = frames * blockAlign;
  const byteRate = sampleRate * blockAlign;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || blockAlign > 0xffff || byteRate > 0xffffffff ||
      byteLength + headerSize - 8 > 0xffffffff) {
    throw new Error('The render exceeds the limits of a standard WAV file.');
  }
  const buffer = new Uint8Array(headerSize + byteLength);
  const view = new DataView(buffer.buffer);
  function fourCC(offset, id) {
    for (let index = 0; index < 4; index++) buffer[offset + index] = id.charCodeAt(index);
  }

  fourCC(0, 'RIFF');
  view.setUint32(4, buffer.length - 8, true);
  fourCC(8, 'WAVE');
  fourCC(12, 'fmt ');
  view.setUint32(16, 40, true);
  view.setUint16(20, 0xfffe, true); // WAVE_FORMAT_EXTENSIBLE
  view.setUint16(22, channels.length, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 32, true);
  view.setUint16(36, 22, true);
  view.setUint16(38, 32, true);
  view.setUint32(40, 0, true); // No speaker assignment for the Pd channels.
  buffer.set([3, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113], 44); // IEEE float subtype
  fourCC(60, 'fact');
  view.setUint32(64, 4, true);
  view.setUint32(68, frames, true);
  fourCC(72, 'data');
  view.setUint32(76, byteLength, true);

  let offset = headerSize;
  for (let frame = 0; frame < frames; frame++) {
    for (const channel of channels) {
      view.setFloat32(offset, channel[frame], true);
      offset += Float32Array.BYTES_PER_ELEMENT;
    }
  }
  return buffer;
}

export function workflowOutputFiles(outcomes, { sequence, captureAudio } = {}) {
  const output = new Map();
  let renderedAudio = false;
  for (const [index, { files, audio }] of outcomes.entries()) {
    const prefix = sequence ? `${index + 1}/` : '';
    for (const [path, bytes] of files ?? []) output.set(prefix + path, bytes);
    if (!captureAudio || !audio?.frames) continue;
    const usedNames = new Set(Array.from(files?.keys() ?? [], (path) => path.split('/')[0]));
    let name = 'render.wav';
    for (let suffix = 2; usedNames.has(name); suffix++) name = `render-${suffix}.wav`;
    output.set(prefix + name, encodeWave(audio));
    renderedAudio = true;
  }
  if (captureAudio && !renderedAudio) throw new Error('The workflow did not capture any audio frames.');
  return output;
}
