/**
 * Minimal state adapter for the RSPL optimizer.
 * Modified for rspopt; the compiler's symbol/type state is intentionally absent.
 * @license Apache-2.0
 */

let nextBarrier = 1;
const barriers = new Map();

export default {
  line: 0,
  getAnnotations() { return []; },
  getBarrierMask(name) {
    if (!barriers.has(name)) {
      barriers.set(name, nextBarrier);
      nextBarrier <<= 1;
    }
    return barriers.get(name);
  },
  throwError(message) { throw new Error(message); },
};
