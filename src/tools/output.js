import { LIMIT } from '../common/constants.js';

// The serialized response carries the result twice (text and structured), with
// JSON escaping; the cap applies to that full size.
export function fits(result) {
  const text = JSON.stringify(result);
  return Buffer.byteLength(text) * 2 + 64 <= LIMIT.RESULT;
}
