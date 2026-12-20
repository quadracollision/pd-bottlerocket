import { equal, isRecord } from './data-json.mjs';
import { isReturnName } from './flow-inputs.mjs';

export function validateRequestFixtures(requests) {
  if (!Array.isArray(requests)) throw new Error('requests must be an array.');
  for (const [index, request] of requests.entries()) {
    if (!isRecord(request) || !isReturnName(request.name) || request.input === undefined ||
        Object.keys(request).some((key) => !['name', 'input', 'reply', 'error'].includes(key)) ||
        Object.hasOwn(request, 'reply') === Object.hasOwn(request, 'error') ||
        (Object.hasOwn(request, 'error') ? typeof request.error !== 'string' : request.reply === undefined)) {
      throw new Error(`Request ${index + 1} needs a name, input, and either a JSON reply or an error string.`);
    }
  }
}

export function replayRequests(requests) {
  let nextRequest = 0;
  let mismatch;
  return {
    request({ name, input }) {
      const actual = { name, input };
      if (mismatch) throw mismatch;
      const expected = requests[nextRequest++];
      if (!expected || expected.name !== name || !equal(expected.input, input)) {
        const expectedRequest = expected ? { name: expected.name, input: expected.input } : null;
        mismatch = new Error(`Host request ${nextRequest} did not match. Expected ` +
          (expectedRequest ? JSON.stringify(expectedRequest) : 'no request') +
          `, received ${JSON.stringify(actual)}.`);
        mismatch.request = { index: nextRequest, expected: expectedRequest, actual };
        throw mismatch;
      }
      if (Object.hasOwn(expected, 'error')) throw new Error(expected.error);
      return expected.reply;
    },
    assertMatched() {
      if (mismatch) throw mismatch;
    },
    assertComplete() {
      if (nextRequest >= requests.length) return;
      const { name, input } = requests[nextRequest];
      const error = new Error(`Expected host request ${nextRequest + 1} (${name}) was never made.`);
      error.request = { index: nextRequest + 1, expected: { name, input }, actual: null };
      throw error;
    },
  };
}
