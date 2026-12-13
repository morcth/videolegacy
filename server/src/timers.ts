/**
 * The injectable clock (plan Task 4): every liveness read and write —
 * `last_seen_at` stamps and staleness comparisons — flows through this
 * interface, so tests drive time with a fake instead of sleeping or
 * wall-clock dates. Production uses `realClock`.
 */
export interface Clock {
  /** Epoch milliseconds — `Date.now()`'s contract. */
  now(): number;
}

/** The production clock: plain `Date.now()`. */
export const realClock: Clock = {
  now: () => Date.now(),
};
