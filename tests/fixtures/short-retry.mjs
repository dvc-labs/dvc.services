// Preload for the boot tests: shortens the five-minute wait of a parked bot, so the retry exit can be observed.
const original = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => original(callback, ms === 300_000 ? 300 : ms, ...args);
