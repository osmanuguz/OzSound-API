// Vercel sunucu fonksiyonu: GET /api/share?track=<trackId>&demo=<optional>
// WhatsApp, Instagram DM, X ve Telegram için şarkıya özel Open Graph (kapak, başlık, sanatçı) kartı üretir
// ve gerçek tarayıcıları anında https://ozsound.com/?track=<trackId> adresine yönlendirir.
const FIRESTORE_BASE =
  'https://firestore.googleapis.com/v1/projects/ozsound-b343b/databases/(default)/documents';

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeOgImage(raw) {
  const s = String(raw || '').trim();
  if (/^https:\/\/(ozsound\.com|www\.ozsound\.com|media\.ozsound\.com|[A-Za-z0-9.-]+\.r2\.dev|[A-Za-z0-9.-]+\.googleusercontent\.com)\//i.test(s)) {
    return s;
  }
  return 'https://ozsound.com/ozsound-icon.png';
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');

  const rawTrack = String(req.query?.track || '').trim();
  const rawDemo = String(req.query?.demo || '').trim();
  const validTrack = /^[A-Za-z0-9_-]{2,80}$/.test(rawTrack) ? rawTrack : '';
  const validDemo = /^[A-Za-z0-9_-]{4,64}$/.test(rawDemo) ? rawDemo : '';

  let title = 'OzSound — Bağımsız Sanatçılar İçin Açık Müzik Sahnesi';
  let description = 'Bağımsız müzikleri keşfet, şarkı sözleriyle dinle ve kendi eserini ücretsiz yayınla.';
  let image = 'https://ozsound.com/ozsound-icon.png';

  if (validTrack) {
    try {
      const resp = await fetch(
        `${FIRESTORE_BASE}/community_tracks/${encodeURIComponent(validTrack)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (resp.ok) {
        const json = await resp.json();
        const f = json?.fields || {};
        const isDemo = Boolean(f.isUnlistedDemo?.booleanValue);
        const storedToken = f.demoToken?.stringValue || '';
        const allowed = !isDemo || (validDemo && storedToken && validDemo === storedToken);

        if (allowed) {
          const trackTitle = f.title?.stringValue || '';
          const artist = f.artist?.stringValue || '';
          const genre = f.genre?.stringValue || '';
          if (trackTitle) {
            title = artist ? `${trackTitle} — ${artist} | OzSound` : `${trackTitle} | OzSound`;
            description = isDemo
              ? `Özel Demo · ${artist || 'OzSound Sanatçısı'} (${genre || 'Bağımsız'}) — Saniyeli geri bildirim bırak.`
              : `${artist || 'Bağımsız Sanatçı'} · ${genre || 'Müzik'} — OzSound üzerinde ücretsiz dinle.`;
          }
          image = safeOgImage(f.coverImageUrl?.stringValue);
        } else {
          title = 'Özel Demo | OzSound';
          description = 'Bu demo yalnızca özel davet linki ile dinlenebilir.';
        }
      }
    } catch {
      // Varsayılan OG meta etiketleriyle devam et
    }
  }

  const targetUrl = validTrack
    ? `https://ozsound.com/?track=${encodeURIComponent(validTrack)}${validDemo ? `&demo=${encodeURIComponent(validDemo)}` : ''}`
    : 'https://ozsound.com/';

  const html = `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <meta property="og:type" content="music.song" />
  <meta property="og:site_name" content="OzSound" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:image" content="${escapeHtml(image)}" />
  <meta property="og:url" content="${escapeHtml(targetUrl)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(image)}" />
  <meta http-equiv="refresh" content="0;url=${escapeHtml(targetUrl)}" />
</head>
<body style="background:#0B0B0D;color:#F5F5F5;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
  <p><a href="${escapeHtml(targetUrl)}" style="color:#FF5500;font-weight:700;text-decoration:none">OzSound açılıyor...</a></p>
</body>
</html>`;

  return res.status(200).send(html);
}
