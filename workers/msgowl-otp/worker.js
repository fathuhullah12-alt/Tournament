/**
 * NPRC MsgOwl SMS OTP Proxy Worker (Cloudflare Workers)
 *
 * Keeps MSGOWL_API_KEY strictly on the server (Cloudflare Worker Secret)
 * and exposes /send, /resend, /verify for https://noonuprc.com.
 *
 * Secret required:
 *   wrangler secret put MSGOWL_API_KEY
 */

const MSGOWL_OTP_BASE = 'https://otp.msgowl.com';
const MSGOWL_REST_BASE = 'https://rest.msgowl.com';
const ALLOWED_ORIGINS = new Set([
  'https://noonuprc.com',
  'https://www.noonuprc.com',
  'https://fathuhullah12-alt.github.io',
  'http://localhost',
  'http://127.0.0.1',
]);

// Soft per-isolate cooldown (45 seconds per phone number) & REST-SMS OTP fallback store
const lastSentAt = new Map();
const restOtpStore = new Map(); // phone -> { id, code, exp, tries }
const COOLDOWN_MS = 45 * 1000;
const REST_OTP_TTL_MS = 5 * 60 * 1000;

function rawRecipsCount(body) {
  return Array.isArray(body.recipients) ? body.recipients.length : 1;
}

function gen6DigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

async function sendRestSms(recipients, msgBody, senderId, apiKey) {
  const res = await fetch(`${MSGOWL_REST_BASE}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `AccessKey ${apiKey}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({
      recipients: recipients.length === 1 ? recipients[0] : recipients,
      sender_id: senderId,
      body: msgBody.slice(0, 900),
    }),
  });
  let data = null;
  try { data = await res.json(); } catch { data = { message: await res.text().catch(() => 'Unexpected MsgOwl response') }; }
  return { status: res.status, ok: res.ok, data };
}

// Checks the Firebase sign-in token for real and that the person is an Admin or Fund staff.
// Uses the person's own token to read their member record, so no extra secret is needed.
const FB_PROJECT = 'tournament-app-bb436';
const FB_WEB_KEY = 'AIzaSyCv3EUi5rlPlUxfa9aTNhcrfxwr8eGlBNA'; // public web key (same as the site)
async function verifyStaff(authHdr) {
  const idToken = authHdr.slice(7).trim();
  if (!idToken) return null;
  const lk = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FB_WEB_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  if (!lk.ok) return null;
  const users = ((await lk.json()) || {}).users || [];
  const uid = users[0] && users[0].localId;
  if (!uid) return null;
  const doc = async (path) => {
    const r = await fetch(`https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents/${path}`, { headers: { Authorization: `Bearer ${idToken}` } });
    return r.ok ? ((await r.json()).fields || {}) : null;
  };
  const link = await doc(`uids/${encodeURIComponent(uid)}`);
  const memberId = link && link.id && link.id.stringValue;
  if (!memberId) return null;
  const m = await doc(`members/${encodeURIComponent(memberId)}`);
  if (!m || !m.uid || m.uid.stringValue !== uid) return null;
  const role = m.role && m.role.stringValue;
  const fundStaff = m.fund && m.fund.booleanValue === true && m.title && String(m.title.stringValue || '').length > 0;
  return (role === 'admin' || fundStaff) ? { uid, memberId, role } : null;
}

function corsHeaders(origin) {
  let allow = 'https://noonuprc.com';
  if (origin) {
    try {
      const u = new URL(origin);
      const base = `${u.protocol}//${u.hostname}`;
      if (ALLOWED_ORIGINS.has(origin) || ALLOWED_ORIGINS.has(base)) {
        allow = origin;
      }
    } catch {}
  }
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(origin),
    },
  });
}

function normalizeMaldivesPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^[79]\d{6}$/.test(digits)) return '960' + digits;
  if (/^960[79]\d{6}$/.test(digits)) return digits;
  if (/^00960[79]\d{6}$/.test(digits)) return digits.slice(2);
  return '';
}

async function callMsgOwl(endpoint, payload, apiKey) {
  const res = await fetch(`${MSGOWL_OTP_BASE}${endpoint}`, {
    method: 'POST',
    headers: {
      'Authorization': `AccessKey ${apiKey}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { message: await res.text().catch(() => 'Unexpected response from MsgOwl') };
  }
  return { status: res.status, ok: res.ok, data };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const restKey = env.MSGOWL_REST_API_KEY || env.MSGOWL_API_KEY || '';
    const otpKey = env.MSGOWL_OTP_API_KEY || env.MSGOWL_API_KEY || env.MSGOWL_REST_API_KEY || '';

    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return json({
        ok: true,
        service: 'nprc-msgowl-otp',
        configured: !!otpKey,
        sms_configured: !!restKey,
        sender_id: env.MSGOWL_SENDER_ID || 'NPRC',
      }, 200, origin);
    }

    if (request.method !== 'POST') {
      return json({ ok: false, error: 'Method not allowed' }, 405, origin);
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: 'Invalid JSON body' }, 400, origin);
    }

    // 0. POST /sms/send -> Direct or bulk SMS via MsgOwl REST API (requires Firebase Bearer token)
    if (path === '/sms/send' || path === '/messages') {
      if (!restKey) {
        return json({ ok: false, error: 'SMS service is not configured yet (missing MSGOWL_REST_API_KEY secret).' }, 503, origin);
      }
      const authHdr = request.headers.get('Authorization') || '';
      if (!authHdr.startsWith('Bearer ') || authHdr.length < 40) {
        return json({ ok: false, error: 'Admin authentication required to send SMS.' }, 401, origin);
      }
      const staff = await verifyStaff(authHdr).catch(() => null);
      if (!staff) {
        return json({ ok: false, error: 'Only Admins and Fund staff can send SMS.' }, 403, origin);
      }
      if (rawRecipsCount(body) > 300) {
        return json({ ok: false, error: 'Too many recipients in one send (max 300).' }, 400, origin);
      }
      const rawRecips = Array.isArray(body.recipients) ? body.recipients : [body.recipients || body.phone_number || body.phone];
      const cleanRecips = [...new Set(rawRecips.map(normalizeMaldivesPhone).filter(Boolean))];
      if (!cleanRecips.length) {
        return json({ ok: false, error: 'No valid Maldives mobile numbers provided.' }, 400, origin);
      }
      const msgBody = String(body.body || body.message || '').trim();
      if (!msgBody) {
        return json({ ok: false, error: 'Message body is required.' }, 400, origin);
      }
      // Sender name is fixed on the server so nobody can send as another name
      const senderId = String(env.MSGOWL_SENDER_ID || 'NPRC').trim().slice(0, 11);
      const res = await fetch(`${MSGOWL_REST_BASE}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `AccessKey ${restKey}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({
          recipients: cleanRecips.length === 1 ? cleanRecips[0] : cleanRecips,
          sender_id: senderId,
          body: msgBody.slice(0, 900),
        }),
      });
      let data = null;
      try { data = await res.json(); } catch { data = { message: await res.text().catch(() => 'Unexpected MsgOwl response') }; }
      if (!res.ok) {
        return json({ ok: false, error: (data && data.message) || `MsgOwl SMS failed (${res.status})`, details: data }, res.status, origin);
      }
      return json({ ok: true, sent: cleanRecips.length, recipients: cleanRecips, data }, 200, origin);
    }

    if (!otpKey) {
      return json({ ok: false, error: 'OTP service is not configured yet (add MSGOWL_REST_API_KEY secret in Cloudflare).' }, 503, origin);
    }

    const phone = normalizeMaldivesPhone(body.phone_number || body.phone);
    if (!phone) {
      return json({ ok: false, error: 'Enter a valid Maldives mobile number (e.g. 7771234 or 9991234).' }, 400, origin);
    }

    // 1. POST /send -> Send 6-digit OTP via MsgOwl
    if (path === '/send' || path === '/otp/send') {
      const prev = lastSentAt.get(phone) || 0;
      const waitMs = COOLDOWN_MS - (Date.now() - prev);
      if (waitMs > 0) {
        const retryAfter = Math.ceil(waitMs / 1000);
        return json({ ok: false, error: `Please wait ${retryAfter}s before requesting another code.`, retry_after: retryAfter }, 429, origin);
      }

      const out = await callMsgOwl('/send', {
        phone_number: phone,
        code_length: 6,
      }, otpKey);

      // Automatic fallback: if only a REST API key is configured and otp.msgowl.com returns 401/403,
      // generate a 6-digit code and deliver it directly through MsgOwl REST SMS (/messages).
      if (!out.ok && (out.status === 401 || out.status === 403) && restKey) {
        const code = gen6DigitCode();
        const sid = Date.now();
        const senderId = String(env.MSGOWL_SENDER_ID || 'NPRC').trim().slice(0, 11);
        const smsOut = await sendRestSms([phone], `Your NPRC verification code is ${code}. Valid for 5 minutes.`, senderId, restKey);
        if (!smsOut.ok) {
          return json({ ok: false, error: (smsOut.data && smsOut.data.message) || `Could not send OTP SMS (${smsOut.status})` }, smsOut.status, origin);
        }
        restOtpStore.set(phone, { id: sid, code, exp: Date.now() + REST_OTP_TTL_MS, tries: 0 });
        lastSentAt.set(phone, Date.now());
        return json({ ok: true, id: sid, phone_number: phone, mode: 'rest_sms' }, 200, origin);
      }

      if (!out.ok) {
        const msg = (out.data && out.data.message) || `Could not send OTP (${out.status})`;
        return json({ ok: false, error: msg, retry_after: out.data && out.data.retry_after }, out.status, origin);
      }

      restOtpStore.delete(phone);
      lastSentAt.set(phone, Date.now());
      return json({
        ok: true,
        id: out.data.id,
        phone_number: out.data.phone_number || phone,
        message_id: out.data.message_id || null,
      }, 200, origin);
    }

    // 2. POST /resend -> Resend existing OTP session
    if (path === '/resend' || path === '/otp/resend') {
      const id = Number(body.id);
      if (!Number.isFinite(id) || id <= 0) {
        return json({ ok: false, error: 'Missing OTP session id.' }, 400, origin);
      }

      const prev = lastSentAt.get(phone) || 0;
      const waitMs = COOLDOWN_MS - (Date.now() - prev);
      if (waitMs > 0) {
        const retryAfter = Math.ceil(waitMs / 1000);
        return json({ ok: false, error: `Please wait ${retryAfter}s before resending.`, retry_after: retryAfter }, 429, origin);
      }

      if (restOtpStore.has(phone) && restKey) {
        const code = gen6DigitCode();
        const sid = Date.now();
        const senderId = String(env.MSGOWL_SENDER_ID || 'NPRC').trim().slice(0, 11);
        const smsOut = await sendRestSms([phone], `Your NPRC verification code is ${code}. Valid for 5 minutes.`, senderId, restKey);
        if (!smsOut.ok) {
          return json({ ok: false, error: (smsOut.data && smsOut.data.message) || `Could not resend OTP SMS (${smsOut.status})` }, smsOut.status, origin);
        }
        restOtpStore.set(phone, { id: sid, code, exp: Date.now() + REST_OTP_TTL_MS, tries: 0 });
        lastSentAt.set(phone, Date.now());
        return json({ ok: true, id: sid, phone_number: phone, mode: 'rest_sms' }, 200, origin);
      }

      const out = await callMsgOwl('/resend', {
        phone_number: phone,
        id,
      }, otpKey);

      if (!out.ok) {
        const msg = (out.data && out.data.message) || `Could not resend OTP (${out.status})`;
        return json({ ok: false, error: msg, retry_after: out.data && out.data.retry_after }, out.status, origin);
      }

      lastSentAt.set(phone, Date.now());
      return json({
        ok: true,
        id: out.data.id || id,
        phone_number: out.data.phone_number || phone,
        message_id: out.data.message_id || null,
      }, 200, origin);
    }

    // 3. POST /verify -> Verify 6-digit OTP code
    if (path === '/verify' || path === '/otp/verify') {
      const code = String(body.code || '').replace(/\D/g, '');
      if (code.length < 4 || code.length > 8) {
        return json({ ok: false, error: 'Enter the 6-digit code sent to your mobile.' }, 400, origin);
      }

      const localRec = restOtpStore.get(phone);
      if (localRec) {
        if (Date.now() > localRec.exp) {
          restOtpStore.delete(phone);
          return json({ ok: false, verified: false, error: 'OTP code expired. Please tap Resend OTP.' }, 400, origin);
        }
        localRec.tries += 1;
        if (localRec.tries > 5) {
          restOtpStore.delete(phone);
          return json({ ok: false, verified: false, error: 'Too many wrong attempts. Please request a new OTP.' }, 429, origin);
        }
        if (localRec.code !== code) {
          return json({ ok: false, verified: false, error: 'Wrong OTP code. Please try again.' }, 400, origin);
        }
        restOtpStore.delete(phone);
        return json({ ok: true, verified: true, id: localRec.id, phone_number: phone, mode: 'rest_sms' }, 200, origin);
      }

      const out = await callMsgOwl('/verify', {
        phone_number: phone,
        code,
      }, otpKey);

      if (!out.ok || !(out.data && out.data.status === true)) {
        const msg = (out.data && out.data.message) || 'Wrong or expired OTP code. Please try again.';
        return json({ ok: false, verified: false, error: msg }, out.ok ? 400 : out.status, origin);
      }

      return json({
        ok: true,
        verified: true,
        id: out.data.id || null,
        phone_number: out.data.phone_number || phone,
      }, 200, origin);
    }

    return json({ ok: false, error: 'Not found' }, 404, origin);
  },
};
