// For test files that reach scryfall.js without testing its pacing: the 500 ms spacing
// passes at once, and the 30 s lockout retry does not hold the finished process open.
const real = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => (ms > 500 ? real(fn, ms, ...args).unref() : real(fn, 0, ...args));
