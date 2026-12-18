// Firebase Auth ID Token doğrulama (harici paket gerektirmez — Google Identity Toolkit REST API)
const FIREBASE_WEB_API_KEY =
  process.env.FIREBASE_WEB_API_KEY || 'AIzaSyDvW2nxdxHwG9Vy7A57iwFnvyDum-hE2qk';
const ADMIN_EMAIL = 'ozsoundofficial@gmail.com';

export async function verifyFirebaseIdToken(req) {
  const authHeader = String(req.headers.authorization || '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return { ok: false, status: 401, error: 'Oturum doğrulaması gerekli.' };
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken || idToken.length > 4096) {
    return { ok: false, status: 401, error: 'Geçersiz oturum belirteci.' };
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ idToken }),
      }
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(json.users) || json.users.length === 0) {
      return { ok: false, status: 401, error: 'Oturum süresi dolmuş veya geçersiz.' };
    }
    const u = json.users[0];
    if (u.disabled) {
      return { ok: false, status: 403, error: 'Hesap devre dışı.' };
    }
    const email = String(u.email || '').toLowerCase();
    const emailVerified = Boolean(u.emailVerified);
    return {
      ok: true,
      user: {
        uid: String(u.localId || ''),
        email,
        emailVerified,
        isAdmin: email === ADMIN_EMAIL && emailVerified,
      },
    };
  } catch {
    return { ok: false, status: 503, error: 'Kimlik doğrulama servisine ulaşılamadı.' };
  }
}
