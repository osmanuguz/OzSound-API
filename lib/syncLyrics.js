// OzSound — Gemini ile şarkı sözü zamanlama (sesi dinleyip her satırın başlangıç saniyesini bulur)
const FIRESTORE_BASE =
  'https://firestore.googleapis.com/v1/projects/ozsound-b343b/databases/(default)/documents';
const SITE_BASE = 'https://osmanuguz.github.io/OzSound/';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';

function stripTimestamps(raw) {
  return String(raw || '')
    .split('\n')
    .map((l) => l.replace(/^\s*\[\d{1,2}:\d{2}(?:\.\d+)?\]\s*/, '').trim())
    .filter(Boolean);
}

function toLrcTag(sec) {
  const s = Math.max(0, sec);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = (s % 60).toFixed(2).padStart(5, '0');
  return `[${mm}:${ss}]`;
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Firestore ${res.status}`);
  return res.json();
}

async function loadTrack(trackId) {
  const doc = await fetchJson(`${FIRESTORE_BASE}/community_tracks/${encodeURIComponent(trackId)}`);
  const f = doc.fields || {};
  return {
    lyrics: f.lyrics?.stringValue || '',
    durationSec: Number(f.durationSec?.integerValue || f.durationSec?.doubleValue || 0),
    audioUrl: f.audioUrl?.stringValue || '',
  };
}

async function loadCloudAudio(trackId) {
  const parts = [];
  let pageToken = '';
  do {
    const url =
      `${FIRESTORE_BASE}/community_tracks/${encodeURIComponent(trackId)}/audio_chunks?pageSize=100` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const page = await fetchJson(url);
    for (const d of page.documents || []) {
      const f = d.fields || {};
      parts.push({
        index: Number(f.index?.integerValue || 0),
        data: f.data?.stringValue || '',
        mime: f.mime?.stringValue || 'audio/mpeg',
      });
    }
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  if (parts.length === 0) return null;
  parts.sort((a, b) => a.index - b.index);
  return { base64: parts.map((p) => p.data).join(''), mime: parts[0].mime };
}

async function loadStaticAudio(audioUrl) {
  if (!audioUrl) return null;
  const url = new URL(audioUrl.replace(/^\.\//, ''), SITE_BASE).toString();
  const res = await fetch(url);
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return { base64: buf.toString('base64'), mime: 'audio/mpeg' };
}

async function askGemini({ audio, lines, durationSec, apiKey }) {
  const numbered = lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
  const prompt = `Bu ses dosyası bir şarkı. Aşağıda şarkının sözleri satır satır, sırasıyla verilmiştir.
Sesi baştan sona dikkatlice dinle ve HER satırın şarkıcı tarafından söylenmeye BAŞLADIĞI anı saniye cinsinden (ondalıklı, örn 12.4) belirle.
Kurallar:
- Satır sırası korunmalı; zamanlar artan sırada olmalı.
- Enstrümantal giriş/ara bölümleri atla; zaman, o satırın ilk kelimesinin duyulduğu an olmalı.
- Tekrar eden satırlar varsa her biri için şarkıdaki kendi sırasına denk gelen anı ver.
- Şarkı süresi yaklaşık ${durationSec || 'bilinmiyor'} saniye.
- Her satır için tam olarak bir sonuç döndür (toplam ${lines.length} adet).

Sözler:
${numbered}`;

  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ inline_data: { mime_type: audio.mime, data: audio.base64 } }, { text: prompt }],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            line: { type: 'INTEGER' },
            start: { type: 'NUMBER' },
          },
          required: ['line', 'start'],
        },
      },
    },
  };

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    }
  );
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message || `Gemini ${res.status}`);
  const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '[]';
  return JSON.parse(text);
}

export async function syncTrackLyrics({ trackId, lyrics: lyricsOverride, apiKey }) {
  if (!apiKey) throw new Error('GEMINI_API_KEY tanımlı değil');
  const track = await loadTrack(trackId);
  const lines = stripTimestamps(lyricsOverride || track.lyrics);
  if (lines.length === 0) throw new Error('Bu parçada şarkı sözü yok');

  const audio = (await loadCloudAudio(trackId)) || (await loadStaticAudio(track.audioUrl));
  if (!audio) throw new Error('Parçanın sesi bulutta bulunamadı');

  const result = await askGemini({ audio, lines, durationSec: track.durationSec, apiKey });

  // Satır eşleştirme + artan sıra garantisi
  const starts = lines.map((_, i) => {
    const hit = result.find((r) => Number(r.line) === i + 1);
    return hit ? Number(hit.start) : NaN;
  });
  let prev = 0;
  for (let i = 0; i < starts.length; i++) {
    if (!Number.isFinite(starts[i]) || starts[i] < prev) {
      const next = starts.slice(i + 1).find((s) => Number.isFinite(s) && s >= prev);
      starts[i] = next !== undefined ? (prev + next) / 2 : prev + 2;
    }
    prev = starts[i];
  }

  const lrc = lines.map((l, i) => `${toLrcTag(starts[i])} ${l}`).join('\n');
  return { lrc, lines: lines.map((text, i) => ({ text, start: Number(starts[i].toFixed(2)) })) };
}
