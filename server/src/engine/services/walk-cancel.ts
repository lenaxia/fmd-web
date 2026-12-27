/**
 * §6.8 walk cancellation cell — a wasmoon-free leaf shared by the
 * main-side engine-thread wrapper and the walker itself.
 *
 * A walk runs on an engine worker that spends most of its time blocked
 * in `Atomics.wait` inside a synchronous module HTTP hop, so a
 * postMessage cancel could not reach it until the hop ends. One Int32
 * cell in a SharedArrayBuffer can: the main thread flips it, and the
 * walker's abort handle reads it at every request, retry, redirect,
 * host-gate wait and `sleep` chunk, and before every page.
 */

/** A fresh cancel cell (cell 0: 0 = live, 1 = cancelled). */
export function createWalkCancelCell(): Int32Array {
  return new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
}

/** Flip a cancel cell (callable from any thread; idempotent). */
export function cancelWalkCell(cell: Int32Array): void {
  Atomics.store(cell, 0, 1);
}

/** True once the cell was flipped. */
export function isWalkCancelled(cell: Int32Array): boolean {
  return Atomics.load(cell, 0) !== 0;
}
