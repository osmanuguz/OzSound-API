// Yerel test: node scripts/test-sync.mjs <trackId>
import { readFileSync } from 'node:fs';
import { syncTrackLyrics } from '../lib/syncLyrics.js';

const envPath = process.env.KEY_ENV_PATH;
let apiKey = process.env.GEMINI_API_KEY;
if (!apiKey && envPath) {
  const m = readFileSync(envPath, 'utf8').match(/^GEMINI_API_KEY\s*=\s*"?([^"\r\n]+)"?/m);
  apiKey = m?.[1];
}

const trackId = process.argv[2];
const t0 = Date.now();
const out = await syncTrackLyrics({ trackId, apiKey });
console.log(`Süre: ${((Date.now() - t0) / 1000).toFixed(1)} sn`);
console.log(out.lrc);
