// Vercel sunucu fonksiyonu: POST /api/sync-lyrics  { trackId, lyrics? }  ->  { lrc, lines }
import { syncTrackLyrics } from '../lib/syncLyrics.js';
import { verifyFirebaseIdToken } from '../lib/verifyFirebaseToken.js';

const ALLOWED_ORIGINS = [
  'https://ozsound.com',
  'https://www.ozsound.com',
  'https://osmanuguz.github.io',
  ...(process.env.ALLOW_LOCALHOST === '1' ? ['http://localhost:5173', 'http://localhost:4173'] : []),
];

export const config = { maxDuration: 60 };

const rateMap = new Map();
function isRateLimited(ip, limitPerMin = 10) {
  const now = Date.now();
  if (rateMap.size > 5000) {
    for (const [k, v] of rateMap) {
      if (now > v.resetAt) rateMap.delete(k);
    }
    if (rateMap.size > 5000) rateMap.clear();
  }
  const entry = rateMap.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60_000;
  }
  entry.count += 1;
  rateMap.set(ip, entry);
  return entry.count > limitPerMin;
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Sadece POST' });

  const authCheck = await verifyFirebaseIdToken(req);
  if (!authCheck.ok) {
    return res.status(authCheck.status).json({ error: authCheck.error });
  }

  const ip = String(
    req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown'
  )
    .split(',')[0]
    .trim();
  if (isRateLimited(ip, 10)) {
    return res.status(429).json({ error: 'Çok fazla istek gönderildi. Lütfen 1 dakika sonra tekrar dene.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const trackId = String(body.trackId || '').trim();
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(trackId)) {
      return res.status(400).json({ error: 'Geçersiz trackId' });
    }
    const authHeader = String(req.headers.authorization || '').trim();
    const idToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const lyrics = typeof body.lyrics === 'string' ? body.lyrics.slice(0, 8000) : undefined;
    const durationSec = Number.isFinite(Number(body.durationSec)) ? Number(body.durationSec) : undefined;
    const out = await syncTrackLyrics({
      trackId,
      lyrics,
      durationSec,
      idToken,
      requesterUid: authCheck.user.uid,
      isAdmin: authCheck.user.isAdmin,
      groqApiKey: process.env.GROQ_API_KEY,
      apiKey: process.env.GEMINI_API_KEY,
    });
    return res.status(200).json(out);
  } catch (err) {
    if (err && err.statusCode === 403) {
      return res.status(403).json({ error: 'Bu parçanın sözlerini yalnızca sahibi veya yönetici senkronize edebilir.' });
    }
    return res.status(500).json({ error: 'Söz senkronizasyon servisi geçici olarak yanıt veremedi.' });
  }
}
