// OzSound — Gemini ile şarkı sözü zamanlama (sesi dinleyip her satırın başlangıç saniyesini bulur)
const FIRESTORE_BASE =
  'https://firestore.googleapis.com/v1/projects/ozsound-b343b/databases/(default)/documents';
const SITE_BASE = 'https://osmanuguz.github.io/OzSound/';
const MODEL_CANDIDATES = [
  { name: process.env.GEMINI_MODEL || 'gemini-flash-latest', disableThinking: true, timeoutMs: 32000 },
  { name: 'gemini-3.8-flash', disableThinking: true, timeoutMs: 22000 },
  { name: 'gemini-flash-lite-latest', disableThinking: false, timeoutMs: 22000 },
];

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
  try {
    const doc = await fetchJson(`${FIRESTORE_BASE}/community_tracks/${encodeURIComponent(trackId)}`);
    const f = doc.fields || {};
    return {
      lyrics: f.lyrics?.stringValue || '',
      durationSec: Number(f.durationSec?.integerValue || f.durationSec?.doubleValue || 0),
      audioUrl: f.audioUrl?.stringValue || '',
    };
  } catch {
    // Yayın öncesi hazırlık aşamasında ana belge henüz oluşturulmamış olabilir
    return { lyrics: '', durationSec: 0, audioUrl: '' };
  }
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

async function callGeminiWithFallback({ body, apiKey }) {
  let lastError = null;
  for (const candidate of MODEL_CANDIDATES) {
    const reqBody = {
      ...body,
      generationConfig: candidate.disableThinking
        ? body.generationConfig
        : {
            temperature: 0,
            responseMimeType: 'application/json',
            responseSchema: body.generationConfig.responseSchema,
          },
    };
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${candidate.name}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          signal: AbortSignal.timeout(candidate.timeoutMs),
          body: JSON.stringify(reqBody),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '[]';
        return JSON.parse(text);
      }
      const msg = json?.error?.message || `Gemini ${res.status}`;
      lastError = new Error(msg);
      continue;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      continue;
    }
  }
  throw lastError || new Error('Gemini modelleri şu an yanıt vermiyor');
}

async function askGeminiAlign({ audio, lines, durationSec, apiKey }) {
  const numbered = lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
  const maxDurText = durationSec > 0 ? `${durationSec} saniye (0.0 ile ${durationSec}.0 arası)` : 'bilinmiyor';
  const prompt = `Bu ses dosyasını (Türkçe şarkı) saniyesi saniyesine dikkatlice dinle ve aşağıdaki söz satırlarını sesle HİZALA (forced alignment).
Şarkının toplam süresi: ${maxDurText}.

KESİN KURALLAR:
1. Her satırın "start" değeri, şarkıcının o satırın İLK KELİMESİNİ söylemeye başladığı GERÇEK saniye olmalıdır (0.1 sn hassasiyetle, örn: 14.3).
2. Enstrümantal giriş, nakarat arası müzik veya solo kısımlarını DİKKATLİCE bekle; söz başlamadan zaman damgası koyma.
3. Tüm "start" değerleri KESİNLİKLE artan sırada olmalı ve ${durationSec > 0 ? `${durationSec} saniyeyi ASLA aşmamalıdır` : 'şarkı süresini aşmamalıdır'}.
4. Tekrar eden nakarat satırları varsa, her satırı şarkıda kendi sırasındaki tekrarla eşleştir.
5. Toplam tam olarak ${lines.length} öğe döndür (line: 1..${lines.length}).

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
      thinkingConfig: { thinkingBudget: 0 },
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

  return callGeminiWithFallback({ body, apiKey });
}

async function askGeminiExtract({ audio, durationSec, apiKey }) {
  const maxDurText = durationSec > 0 ? `${durationSec} saniye (0.0 ile ${durationSec}.0 arası)` : 'bilinmiyor';
  const prompt = `Bu ses dosyasını baştan sona dikkatlice dinle. Şarkıda söylenen TÜM sözleri (hangi dildeyse — Türkçe, İngilizce vb.) doğal dize/satır halinde yazıya dök ve her satırın şarkıcı tarafından söylenmeye BAŞLADIĞI gerçek saniyeyi (0.1 sn hassasiyetle) belirle.
Şarkının toplam süresi: ${maxDurText}.

KESİN KURALLAR:
1. Sadece gerçekten söylenen şarkı sözlerini yaz; enstrümantal kısımları, "[Müzik]" veya "(Solo)" gibi etiketleri YAZMA.
2. Parça tamamen enstrümantalse ve hiç vokal yoksa boş dizi [] döndür.
3. Her satırın "start" değeri artan sırada olmalı ve ${durationSec > 0 ? `${durationSec} saniyeyi ASLA aşmamalıdır` : 'şarkı süresini aşmamalıdır'}.
4. Her öğede "text" (dize metni) ve "start" (saniye) olsun.`;

  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ inline_data: { mime_type: audio.mime, data: audio.base64 } }, { text: prompt }],
      },
    ],
    generationConfig: {
      temperature: 0,
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            text: { type: 'STRING' },
            start: { type: 'NUMBER' },
          },
          required: ['text', 'start'],
        },
      },
    },
  };

  return callGeminiWithFallback({ body, apiKey });
}

export async function syncTrackLyrics({ trackId, lyrics: lyricsOverride, durationSec: durationOverride, apiKey }) {
  if (!apiKey) throw new Error('GEMINI_API_KEY tanımlı değil');
  const track = await loadTrack(trackId);
  const effectiveDuration = Number(durationOverride || track.durationSec || 0);
  const lines = stripTimestamps(lyricsOverride || track.lyrics);

  const audio = (await loadCloudAudio(trackId)) || (await loadStaticAudio(track.audioUrl));
  if (!audio) throw new Error('Parçanın sesi bulutta bulunamadı');

  const maxSec = effectiveDuration > 5 ? effectiveDuration - 1 : 9999;

  // Kullanıcı söz yazmadıysa Gemini hem sözleri çıkarır hem zamanlar
  if (lines.length === 0) {
    const extracted = await askGeminiExtract({ audio, durationSec: effectiveDuration, apiKey });
    if (!Array.isArray(extracted) || extracted.length === 0) {
      return { lrc: '', lines: [] };
    }
    const clean = [];
    let prev = 0;
    for (const item of extracted) {
      const text = String(item?.text || '').trim();
      if (!text || /^[\[(].*[\])]$/.test(text)) continue;
      let start = Number(item?.start);
      if (!Number.isFinite(start) || start < prev || start > maxSec) {
        start = Math.min(maxSec, prev + 2.5);
      }
      prev = start;
      clean.push({ text, start: Number(start.toFixed(2)) });
    }
    const lrc = clean.map((c) => `${toLrcTag(c.start)} ${c.text}`).join('\n');
    return { lrc, lines: clean };
  }

  // Kullanıcı kendi sözlerini yazdıysa birebir koruyup zamanlar
  const result = await askGeminiAlign({ audio, lines, durationSec: effectiveDuration, apiKey });

  // Satır eşleştirme + durationSec üst sınırı + artan sıra garantisi
  const starts = lines.map((_, i) => {
    const hit = result.find((r) => Number(r.line) === i + 1);
    const val = hit ? Number(hit.start) : NaN;
    return Number.isFinite(val) && val >= 0 && val <= maxSec ? val : NaN;
  });
  let prev = 0;
  for (let i = 0; i < starts.length; i++) {
    if (!Number.isFinite(starts[i]) || starts[i] < prev) {
      const next = starts.slice(i + 1).find((s) => Number.isFinite(s) && s >= prev);
      starts[i] = next !== undefined ? (prev + next) / 2 : Math.min(maxSec, prev + 2);
    }
    prev = starts[i];
  }

  const lrc = lines.map((l, i) => `${toLrcTag(starts[i])} ${l}`).join('\n');
  return { lrc, lines: lines.map((text, i) => ({ text, start: Number(starts[i].toFixed(2)) })) };
}
