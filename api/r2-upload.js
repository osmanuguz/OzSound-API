// Vercel sunucu fonksiyonu: POST /api/r2-upload
// Yüklenen ses dosyasını AWS SigV4 ile Cloudflare R2'ye (10 GB ücretsiz, 0 çıkış trafiği ücreti) yükler.
// R2 ortam değişkenleri henüz tanımlı değilse { uploaded: false } döner ve istemci güvenle Firestore yedeğine düşer.
import crypto from 'node:crypto';
import { verifyFirebaseIdToken } from '../lib/verifyFirebaseToken.js';

const ALLOWED_ORIGINS = [
  'https://ozsound.com',
  'https://www.ozsound.com',
  'https://osmanuguz.github.io',
  ...(process.env.ALLOW_LOCALHOST === '1' ? ['http://localhost:5173', 'http://localhost:4173'] : []),
];

const MIME_TO_EXT = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
};

export const config = {
  maxDuration: 30,
  api: { bodyParser: { sizeLimit: '18mb' } },
};

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function signR2Put({ accountId, accessKeyId, secretAccessKey, bucket, key, contentType, payload }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(payload);

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest)),
  ].join('\n');

  const kDate = hmac(Buffer.from(`AWS4${secretAccessKey}`, 'utf8'), dateStamp);
  const kRegion = hmac(kDate, 'auto');
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    url: `https://${host}${canonicalUri}`,
    headers: {
      'Content-Type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  };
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
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Sadece POST' });

  const authCheck = await verifyFirebaseIdToken(req);
  if (!authCheck.ok) {
    return res.status(authCheck.status).json({ error: authCheck.error });
  }

  const accountId = (process.env.R2_ACCOUNT_ID || '').trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucket = (process.env.R2_BUCKET_NAME || '').trim();
  const publicBase = (process.env.R2_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBase) {
    return res.status(200).json({ uploaded: false, reason: 'r2_not_configured' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const trackId = String(body.trackId || '').trim();
    const mime = String(body.mime || 'audio/mpeg').toLowerCase().trim();
    const base64 = String(body.base64 || '').trim();

    if (!/^[A-Za-z0-9_-]{3,80}$/.test(trackId)) {
      return res.status(400).json({ error: 'Geçersiz trackId' });
    }
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
      return res.status(400).json({ error: 'Desteklenmeyen ses biçimi' });
    }
    if (!base64 || base64.length > 20_000_000) {
      return res.status(400).json({ error: 'Ses dosyası boş veya 15 MB sınırını aşıyor.' });
    }

    const payload = Buffer.from(base64, 'base64');
    if (payload.length === 0 || payload.length > 15 * 1024 * 1024) {
      return res.status(400).json({ error: 'Ses dosyası boyutu geçersiz.' });
    }

    const key = `tracks/${authCheck.user.uid}/${trackId}.${ext}`;
    const signed = signR2Put({
      accountId,
      accessKeyId,
      secretAccessKey,
      bucket,
      key,
      contentType: mime,
      payload,
    });

    const putRes = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: payload,
      signal: AbortSignal.timeout(25000),
    });
    if (!putRes.ok) {
      return res.status(502).json({ uploaded: false, reason: `r2_http_${putRes.status}` });
    }

    return res.status(200).json({
      uploaded: true,
      audioUrl: `${publicBase}/${key}`,
    });
  } catch {
    return res.status(500).json({ uploaded: false, reason: 'r2_upload_error' });
  }
}
