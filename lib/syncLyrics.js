// OzSound — Groq Whisper Large v3 (gerçek kelime zaman damgası) + Gemini yedekli söz hizalama motoru
const FIRESTORE_BASE =
  'https://firestore.googleapis.com/v1/projects/ozsound-b343b/databases/(default)/documents';
const SITE_BASE = 'https://ozsound.com/';
const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MODEL = process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3';

const GEMINI_FALLBACK_MODELS = [
  { name: process.env.GEMINI_MODEL || 'gemini-flash-latest', disableThinking: true, timeoutMs: 30000 },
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

function normalizeWord(w) {
  return String(w || '')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '');
}

function wordSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.85;
  // Basit Levenshtein benzerliği
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return 1 - dp[m][n] / Math.max(m, n);
}

async function fetchJson(url, idToken) {
  const headers = idToken ? { Authorization: `Bearer ${idToken}` } : undefined;
  const res = await fetch(url, headers ? { headers } : undefined);
  if (!res.ok) throw new Error(`Firestore ${res.status}`);
  return res.json();
}

async function loadTrack(trackId, idToken) {
  try {
    const doc = await fetchJson(
      `${FIRESTORE_BASE}/community_tracks/${encodeURIComponent(trackId)}`,
      idToken
    );
    const f = doc.fields || {};
    return {
      uid: f.uid?.stringValue || '',
      lyrics: f.lyrics?.stringValue || '',
      durationSec: Number(f.durationSec?.integerValue || f.durationSec?.doubleValue || 0),
      audioUrl: f.audioUrl?.stringValue || '',
    };
  } catch {
    return { uid: '', lyrics: '', durationSec: 0, audioUrl: '' };
  }
}

async function loadCloudAudio(trackId, idToken) {
  const parts = [];
  let pageToken = '';
  do {
    const url =
      `${FIRESTORE_BASE}/community_tracks/${encodeURIComponent(trackId)}/audio_chunks?pageSize=100` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const page = await fetchJson(url, idToken);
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

const MAX_STATIC_AUDIO_BYTES = 15 * 1024 * 1024;
const ALLOWED_AUDIO_ORIGIN = new URL(SITE_BASE).origin;

async function loadStaticAudio(audioUrl) {
  if (!audioUrl || typeof audioUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(audioUrl.replace(/^\.\//, ''), SITE_BASE);
  } catch {
    return null;
  }
  // SSRF koruması: yalnızca ozsound.com altındaki /audio/ dosyalarına izin ver
  if (parsed.origin !== ALLOWED_AUDIO_ORIGIN || !parsed.pathname.startsWith('/audio/')) {
    return null;
  }
  const res = await fetch(parsed.toString(), {
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_STATIC_AUDIO_BYTES) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > MAX_STATIC_AUDIO_BYTES) return null;
  return { base64: buf.toString('base64'), mime: 'audio/mpeg' };
}

function guessAudioExt(mime) {
  if (/mp4|m4a/i.test(mime)) return 'm4a';
  if (/wav/i.test(mime)) return 'wav';
  if (/ogg/i.test(mime)) return 'ogg';
  if (/webm/i.test(mime)) return 'webm';
  return 'mp3';
}

/** Groq Whisper Large v3 ile gerçek kelime & segment zaman damgalarını çıkarır (2–4 sn) */
async function transcribeWithGroq({ audio, hintLyrics, groqApiKey }) {
  const buf = Buffer.from(audio.base64, 'base64');
  const ext = guessAudioExt(audio.mime);
  const blob = new Blob([buf], { type: audio.mime || 'audio/mpeg' });
  const form = new FormData();
  form.append('file', blob, `track.${ext}`);
  form.append('model', GROQ_MODEL);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  form.append('timestamp_granularities[]', 'word');
  form.append('timestamp_granularities[]', 'segment');

  const res = await fetch(GROQ_TRANSCRIBE_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${groqApiKey}` },
    signal: AbortSignal.timeout(45000),
    body: form,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json?.error?.message || `Groq Whisper ${res.status}`);
  }
  return json;
}

/** Whisper kelime zaman damgalarını kullanıcının orijinal satırlarıyla yüksek doğrulukla hizalar */
function alignLinesToWhisperWords(lines, whisperWords, maxSec) {
  const wList = (whisperWords || [])
    .map((w) => ({
      norm: normalizeWord(w.word),
      start: Number(w.start),
      end: Number(w.end),
    }))
    .filter((w) => w.norm.length > 0 && Number.isFinite(w.start));

  if (wList.length === 0) return null;

  const starts = new Array(lines.length).fill(NaN);
  let cursor = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineWords = lines[i]
      .split(/\s+/)
      .map(normalizeWord)
      .filter((w) => w.length >= 2);
    if (lineWords.length === 0) continue;

    // Yakın pencere içinde satırın TÜM kelimelerini (sadece ilk kelime değil!) karşılaştır
    const searchEnd = Math.min(wList.length, cursor + Math.max(18, lineWords.length * 4));
    let bestScore = 0;
    let bestIdx = -1;

    for (let j = cursor; j < searchEnd; j++) {
      const span = Math.min(lineWords.length, wList.length - j);
      if (span <= 0) break;

      // Satırın her kelimesi için [j .. j+span+1] penceresindeki en iyi benzerliği topla
      let matchedSum = 0;
      for (let k = 0; k < span; k++) {
        let bestW = 0;
        const winStart = Math.max(j, j + k - 1);
        const winEnd = Math.min(wList.length, j + k + 3);
        for (let p = winStart; p < winEnd; p++) {
          const sim = wordSimilarity(lineWords[k], wList[p].norm);
          if (sim > bestW) bestW = sim;
        }
        matchedSum += bestW;
      }
      const lineSim = matchedSum / span;
      const firstSim = wordSimilarity(lineWords[0], wList[j].norm);
      // Uzaklık cezası: çok ileri atlayıp sonraki nakaratta aynı kelimeye sıçramayı engelle
      const distPenalty = ((j - cursor) / Math.max(1, searchEnd - cursor)) * 0.14;
      const total = lineSim * 0.75 + firstSim * 0.25 - distPenalty;

      if (total > bestScore) {
        bestScore = total;
        bestIdx = j;
      }
    }

    if (bestIdx >= 0 && bestScore >= 0.48) {
      starts[i] = Math.min(maxSec, Math.max(0, wList[bestIdx].start));
      cursor = Math.min(wList.length - 1, bestIdx + Math.max(1, lineWords.length - 1));
    }
  }

  // Eşleşmeyen arada kalan satırları komşularından lineer enterpolasyonla doldur
  let prev = 0;
  for (let i = 0; i < starts.length; i++) {
    if (!Number.isFinite(starts[i]) || starts[i] < prev) {
      let nextIdx = -1;
      for (let k = i + 1; k < starts.length; k++) {
        if (Number.isFinite(starts[k]) && starts[k] >= prev) {
          nextIdx = k;
          break;
        }
      }
      if (nextIdx > i) {
        const step = (starts[nextIdx] - prev) / (nextIdx - i + 1);
        starts[i] = prev + step;
      } else {
        starts[i] = Math.min(maxSec, prev + 2.5);
      }
    }
    prev = starts[i];
  }

  return starts;
}

/** Gemini yedek motoru (sadece GROQ_API_KEY yoksa veya Groq başarısız olursa) */
async function syncWithGeminiFallback({ audio, lines, effectiveDuration, maxSec, geminiApiKey }) {
  const isExtract = lines.length === 0;
  const prompt = isExtract
    ? `Bu ses dosyasındaki söylenen tüm şarkı sözlerini satır satır ve başlangıç saniyeleriyle (0.1 sn hassasiyetle, 0-${effectiveDuration || 300} sn arası) JSON dizisi olarak döndür. Enstrümantalse [] döndür.`
    : `Bu ses dosyasını dinle ve aşağıdaki ${lines.length} satırın başlangıç saniyelerini (0-${effectiveDuration || 300} sn, artan sırada) JSON dizisi olarak döndür:\n${lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`;

  const schema = isExtract
    ? {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { text: { type: 'STRING' }, start: { type: 'NUMBER' } },
          required: ['text', 'start'],
        },
      }
    : {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { line: { type: 'INTEGER' }, start: { type: 'NUMBER' } },
          required: ['line', 'start'],
        },
      };

  let lastErr = null;
  for (const c of GEMINI_FALLBACK_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${c.name}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey },
          signal: AbortSignal.timeout(c.timeoutMs),
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [{ inline_data: { mime_type: audio.mime, data: audio.base64 } }, { text: prompt }],
              },
            ],
            generationConfig: c.disableThinking
              ? { temperature: 0, thinkingConfig: { thinkingBudget: 0 }, responseMimeType: 'application/json', responseSchema: schema }
              : { temperature: 0, responseMimeType: 'application/json', responseSchema: schema },
          }),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        lastErr = new Error(json?.error?.message || `Gemini ${res.status}`);
        continue;
      }
      const parsed = JSON.parse(json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '[]');
      if (isExtract) {
        const clean = [];
        let prev = 0;
        for (const item of parsed) {
          const text = String(item?.text || '').trim();
          if (!text) continue;
          let start = Number(item?.start);
          if (!Number.isFinite(start) || start < prev || start > maxSec) start = Math.min(maxSec, prev + 2.5);
          prev = start;
          clean.push({ text, start: Number(start.toFixed(2)) });
        }
        return { lrc: clean.map((x) => `${toLrcTag(x.start)} ${x.text}`).join('\n'), lines: clean };
      }
      const starts = lines.map((_, i) => {
        const hit = parsed.find((r) => Number(r.line) === i + 1);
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
      return {
        lrc: lines.map((l, i) => `${toLrcTag(starts[i])} ${l}`).join('\n'),
        lines: lines.map((text, i) => ({ text, start: Number(starts[i].toFixed(2)) })),
      };
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr || new Error('Senkronizasyon servisi şu an yanıt vermiyor');
}

export async function syncTrackLyrics({
  trackId,
  lyrics: lyricsOverride,
  durationSec: durationOverride,
  idToken,
  requesterUid,
  isAdmin = false,
  apiKey,
  groqApiKey,
}) {
  const track = await loadTrack(trackId, idToken);
  if (track.uid && requesterUid && !isAdmin && track.uid !== requesterUid) {
    const err = new Error('Forbidden');
    err.statusCode = 403;
    throw err;
  }
  const effectiveDuration = Number(durationOverride || track.durationSec || 0);
  const lines = stripTimestamps(lyricsOverride || track.lyrics);

  const audio = (await loadCloudAudio(trackId, idToken)) || (await loadStaticAudio(track.audioUrl));
  if (!audio) throw new Error('Parçanın sesi bulutta bulunamadı');

  const maxSec = effectiveDuration > 5 ? effectiveDuration - 1 : 9999;

  // 1. ÖNCELİK: Groq Whisper Large v3 (gerçek kelime zaman damgası, 2-4 sn)
  if (groqApiKey) {
    try {
      const whisper = await transcribeWithGroq({
        audio,
        hintLyrics: lines.join(' '),
        groqApiKey,
      });

      const durFromAudio = Number(whisper.duration || 0);
      const realMax = durFromAudio > 5 ? durFromAudio - 0.5 : maxSec;

      // Kullanıcı söz yazmadıysa Whisper segmentlerinden temiz satırlar üret
      if (lines.length === 0) {
        const segs = Array.isArray(whisper.segments) ? whisper.segments : [];
        const clean = [];
        let prev = 0;
        for (const seg of segs) {
          const text = String(seg?.text || '')
            .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}♪♫]/gu, '')
            .trim();
          if (!text || text.length < 2 || /^[\[(].*[\])]$/.test(text)) continue;
          // Whisper bazen sessiz/müzik kısmında halüsinasyon yapabilir (no_speech_prob > 0.75 atla)
          if (Number(seg?.no_speech_prob || 0) > 0.75) continue;
          const start = Math.min(realMax, Math.max(prev, Number(seg.start || 0)));
          prev = start;
          clean.push({ text, start: Number(start.toFixed(2)) });
        }
        return {
          provider: 'groq-whisper-large-v3',
          lrc: clean.map((c) => `${toLrcTag(c.start)} ${c.text}`).join('\n'),
          lines: clean,
        };
      }

      // Kullanıcı kendi sözlerini yazdıysa Whisper'ın gerçek kelime zaman damgalarıyla hizala!
      const alignedStarts = alignLinesToWhisperWords(lines, whisper.words, realMax);
      if (alignedStarts) {
        return {
          provider: 'groq-whisper-large-v3',
          lrc: lines.map((l, i) => `${toLrcTag(alignedStarts[i])} ${l}`).join('\n'),
          lines: lines.map((text, i) => ({ text, start: Number(alignedStarts[i].toFixed(2)) })),
        };
      }
    } catch (err) {
      if (!apiKey) throw err;
      // Groq geçici hata verirse sessizce Gemini yedeğine düş
    }
  }

  // 2. YEDEK: Gemini
  if (!apiKey) throw new Error('GROQ_API_KEY veya GEMINI_API_KEY tanımlı değil');
  const out = await syncWithGeminiFallback({
    audio,
    lines,
    effectiveDuration,
    maxSec,
    geminiApiKey: apiKey,
  });
  return { provider: 'gemini-fallback', ...out };
}
