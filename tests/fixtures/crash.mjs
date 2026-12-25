// Preload for the boot tests: a bug after startup whose message carries a value that must never be logged.
setTimeout(() => { throw new TypeError(`boom ${process.env.CRASH_MARKER}`); }, 300);
