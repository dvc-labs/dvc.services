import { parseHealthHost, parsePort } from './config.js';
import { probeUrl } from './health.js';

let url: string;
// Same parsing as the bot, so a value the bot accepts is never probed on a different address.
try { url = probeUrl(parseHealthHost(process.env), parsePort(process.env)); }
catch { process.exit(1); }
try {
  const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
  process.exitCode = response.ok ? 0 : 1;
} catch { process.exitCode = 1; }
