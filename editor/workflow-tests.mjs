import { childPointer, equal, isRecord, own } from './data-json.mjs';
import { workflowErrorDetails } from './workflow-errors.mjs';
import { encodeWave } from './workflow-output.mjs';
import { replayRequests } from './workflow-requests.mjs';
import { openWorkflow, sha256 } from './workflow-runtime.mjs';

function firstDifference(expected, actual, pointer = '') {
  if (expected === actual) return;
  const comparable = (Array.isArray(expected) && Array.isArray(actual)) || (isRecord(expected) && isRecord(actual));
  if (!comparable) return { pointer, reason: 'changed', expected, actual };
  for (const [key, value] of Object.entries(expected)) {
    const child = childPointer(pointer, key);
    if (!own(actual, key)) return { pointer: child, reason: 'missing', expected: value };
    const difference = firstDifference(value, actual[key], child);
    if (difference) return difference;
  }
  for (const [key, value] of Object.entries(actual)) {
    if (!own(expected, key)) return { pointer: childPointer(pointer, key), reason: 'unexpected', actual: value };
  }
}

async function audioDifferences(expected, audio) {
  const { sampleRate, frames, channels } = audio;
  const failures = [];
  const metrics = { sampleRate, frames, channels: channels.length };
  const expectedMetrics = { ...expected, channels: expected.channels ?? expected.peaks?.length };
  for (const [metric, actual] of Object.entries(metrics)) {
    if (expectedMetrics[metric] !== undefined && expectedMetrics[metric] !== actual) {
      failures.push({ metric, expected: expectedMetrics[metric], actual });
    }
  }
  for (const [index, range] of (expected.peaks ?? []).entries()) {
    const samples = channels[index];
    if (!samples) continue;
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    if (!Number.isFinite(peak) || peak < (range.minimum ?? 0) || peak > (range.maximum ?? Infinity)) {
      failures.push({ metric: `peak on channel ${index + 1}`, expected: range, actual: Number.isFinite(peak) ? peak : null });
    }
  }
  if (expected.sha256 !== undefined) {
    const actual = frames && channels.length ? await sha256(encodeWave(audio)) : null;
    if (actual !== expected.sha256.toLowerCase()) {
      failures.push({ metric: 'WAV SHA-256', expected: expected.sha256, actual });
    }
  }
  return failures;
}

export async function testWorkflow(project, { print, sampleRate, onCase } = {}) {
  if (!project.cases.length) throw new Error('This workflow has no test cases.');
  const cases = [];
  for (const testCase of project.cases) {
    const result = await runCase(project, testCase, { print, sampleRate });
    cases.push(result);
    onCase?.(result);
  }
  return { ok: cases.every(({ ok }) => ok), cases };
}

async function runCase(project, { name, steps, ...single }, options) {
  const sequence = steps ?? [single];
  const base = project.entry.slice(0, project.entry.lastIndexOf('/') + 1);
  const failures = [];
  let step, operation;
  let replay;
  const observations = new Map();
  function observe(kind, field) {
    if (!sequence.some((entry) => entry[field] !== undefined)) return;
    return (actual) => {
      const check = observations.get(kind);
      if (!check) return;
      const expected = check.values[check.next++] ?? null;
      if (!equal(actual, expected)) failures.push({ step, operation, kind, index: check.next, expected, actual });
    };
  }
  const onEvent = observe('event', 'events');
  const trace = observe('trace', 'traces');
  const request = sequence.some((entry) => entry.requests !== undefined) ? (actual) => replay.request(actual) : undefined;

  let workflow;
  try {
    workflow = await openWorkflow(project, { ...options, request, onEvent, trace });
    for (const [index, entry] of sequence.entries()) {
      if (steps) step = index + 1;
      operation = entry.operation;
      replay = replayRequests(entry.requests ?? []);
      observations.clear();
      if (entry.events !== undefined) observations.set('event', { values: entry.events, next: 0 });
      if (entry.traces !== undefined) observations.set('trace', { values: entry.traces, next: 0 });
      const attachments = entry.files && new Map(Object.entries(entry.files).map(([path, fixture]) => {
        const source = base + fixture;
        if (!project.files.has(source)) throw new Error(`Missing project fixture ${fixture} for file input ${path}.`);
        return [path, project.files.get(source)];
      }));
      let result, files, audio, actualError;
      try {
        const captureFiles = entry.expectFileHashes !== undefined;
        const captureAudio = entry.expectAudio !== undefined;
        const outcome = await workflow.runAsync(entry.input, { operation, captureFiles, captureAudio, files: attachments });
        if (captureFiles || captureAudio) ({ result, files, audio } = outcome);
        else result = outcome;
      } catch (error) {
        if (!entry.expectError) throw error;
        actualError = { message: String(error?.message ?? error), ...workflowErrorDetails(error) };
      } finally {
        replay.assertMatched();
      }
      replay.assertComplete();
      if (entry.expectError) {
        const expected = entry.expectError;
        const location = expected.location && { path: [], ...expected.location };
        const nativeLocation = expected.nativeLocation && { path: [], ...expected.nativeLocation };
        if (!actualError || (expected.message && !actualError.message.includes(expected.message)) ||
            (location && !equal(actualError.location, location)) || (nativeLocation && !equal(actualError.nativeLocation, nativeLocation)) ||
            (expected.validation && !equal(actualError.validation, expected.validation))) {
          failures.push({ step, operation, kind: 'expected-error', expected, actual: actualError ?? null });
        }
      } else {
        for (const [output, expected] of Object.entries(entry.expect)) {
          const actual = result[output];
          const difference = firstDifference(expected, actual);
          if (difference) failures.push({ step, operation, kind: 'mismatch', output, expected, actual, difference });
        }
        for (const [output, expected] of Object.entries(entry.expectFileHashes ?? {})) {
          const actual = await sha256(files.get(output));
          if (actual !== expected.toLowerCase()) failures.push({ step, operation, kind: 'file-hash', output, expected, actual });
        }
        if (entry.expectAudio !== undefined) {
          for (const difference of await audioDifferences(entry.expectAudio, audio)) {
            failures.push({ step, operation, kind: 'audio', ...difference });
          }
        }
      }
      for (const [kind, { values, next }] of observations) {
        for (let index = next; index < values.length; index++) {
          failures.push({ step, operation, kind, index: index + 1, expected: values[index], actual: null });
        }
      }
    }
  } catch (error) {
    failures.push({
      step, operation, kind: error.request ? 'host-request' : 'runtime',
      message: error.message, ...workflowErrorDetails(error),
    });
  } finally {
    workflow?.close();
  }
  return { name, ok: failures.length === 0, failures };
}
