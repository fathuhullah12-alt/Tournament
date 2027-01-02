/**
 * NPRC MsgOwl SMS Worker (Cloudflare Workers)
 *
 * Keeps the MsgOwl keys on the server and is the only place that decides an SMS code is right.
 *
 * SMS codes go ONLY to the mobile number an admin listed for that Member ID (phones/{id}),
 * except when a signed-in member verifies a new number for their own account.
 * After a right code, the worker itself writes otpok/{memberId} = { uid, purpose, phone, at }.
 * The database rules only allow sign-up / self-service password reset when that record exists
 * for the same new login, so the code can't be skipped from the browser.
 *
 * Secrets (Cloudflare → Worker → Settings → Variables and Secrets):
 *   MSGOWL_API_KEY       MsgOwl key (or MSGOWL_OTP_API_KEY / MSGOWL_REST_API_KEY)
 *   OTP_BOT_EMAIL        any email for the worker's own login, e.g. otp-bot@noonuprc.com
 *   OTP_BOT_PASSWORD     a long random password (20+ characters)
 * The worker creates its login on first use. An admin then taps "Link SMS worker" on the site.
 *
 * Endpoints:
 *   GET  /health
 *   GET  /bot-uid                         -> { uid } of the worker's login (for linking)
 *   POST /otp/start   { member_id, purpose: 'join'|'reset'|'phone', phone?, idToken? }
 *   POST /otp/resend  { member_id, purpose, id, phone?, idToken? }
 *   POST /otp/verify  { member_id, purpose, code, idToken, phone? }
 *   POST /sms/send    (Admin / Fund staff only, Firebase token in Authorization)
 *   POST /cron/birthdays (Admin / Fund staff manual trigger; optional { dryRun: true })
 *   CRON 30 3 * * *   (08:30 MVT daily — automated club birthday wishes via MsgOwl REST SMS)
 */

const MSGOWL_OTP_BASE = 'https://otp.msgowl.com';
const MSGOWL_REST_BASE = 'https://rest.msgowl.com';
const FB_PROJECT = 'tournament-app-bb436';
const FB_WEB_KEY = 'AIzaSyCv3EUi5rlPlUxfa9aTNhcrfxwr8eGlBNA'; // public web key (same as the site)
const FS_BASE = `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents`;
const ALLOWED_ORIGINS = new Set([
  'https://noonuprc.com',
  'https://www.noonuprc.com',
  'https://fathuhullah12-alt.github.io',
  'http://localhost',
  'http://127.0.0.1',
]);

// Soft per-isolate limits & REST-SMS fallback store
const lastSentAt = new Map();      // member|phone -> ms
const sentToday = new Map();       // member -> { day, n }
const restOtpStore = new Map();    // phone -> { id, code, exp, tries }
const COOLDOWN_MS = 45 * 1000;
const MAX_PER_DAY = 6;
const REST_OTP_TTL_MS = 5 * 60 * 1000;

// ---------- helpers ----------
function corsHeaders(origin) {
  let allow = 'https://noonuprc.com';
  if (origin) {
    try {
      const u = new URL(origin);
      const base = `${u.protocol}//${u.hostname}`;
      if (ALLOWED_ORIGINS.has(origin) || ALLOWED_ORIGINS.has(base)) allow = origin;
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
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(origin) },
  });
}
function normalizeMaldivesPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (/^[79]\d{6}$/.test(d)) return '960' + d;
  if (/^960[79]\d{6}$/.test(d)) return d;
  if (/^00960[79]\d{6}$/.test(d)) return d.slice(2);
  return '';
}
function maskPhone(p) {
  const s = String(p || '');
  return s.length === 10 ? `+960 ${s.slice(3, 4)}**-**${s.slice(8)}` : '***';
}
function gen6DigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}
function cleanMemberId(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9_.:@+-]{1,40}$/.test(s) ? s : '';
}
async function msgOwl(base, endpoint, payload, apiKey) {
  const res = await fetch(`${base}${endpoint}`, {
    method: 'POST',
    headers: { 'Authorization': `AccessKey ${apiKey}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await res.json(); } catch { data = { message: await res.text().catch(() => 'Unexpected MsgOwl response') }; }
  return { status: res.status, ok: res.ok, data };
}

// ---------- Firebase ----------
async function lookupUid(idToken) {
  if (!idToken) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FB_WEB_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  if (!r.ok) return null;
  const u = (((await r.json()) || {}).users || [])[0];
  return u && u.localId ? u.localId : null;
}
async function fsGet(path, token) {
  const r = await fetch(`${FS_BASE}/${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`read ${path.split('/')[0]} failed (${r.status})`);
  return (await r.json()).fields || {};
}
async function fsList(col, token) {
  const out = [];
  let pageToken = '';
  for (let guard = 0; guard < 20; guard++) {
    const qs = `?pageSize=300${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
    const r = await fetch(`${FS_BASE}/${col}${qs}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (r.status === 404) break;
    if (!r.ok) throw new Error(`list ${col} failed (${r.status})`);
    const d = await r.json();
    if (Array.isArray(d.documents)) out.push(...d.documents);
    if (!d.nextPageToken) break;
    pageToken = d.nextPageToken;
  }
  return out;
}
const sv = (f, k) => (f && f[k] && (f[k].stringValue ?? f[k].booleanValue ?? f[k].integerValue)) ?? null;

let botCache = null; // { token, uid, exp }
async function botLogin(env) {
  if (botCache && botCache.exp > Date.now() + 60000) return botCache;
  if (!env.OTP_BOT_EMAIL || !env.OTP_BOT_PASSWORD) throw new Error('Worker login is not set up (OTP_BOT_EMAIL / OTP_BOT_PASSWORD).');
  const body = JSON.stringify({ email: env.OTP_BOT_EMAIL, password: env.OTP_BOT_PASSWORD, returnSecureToken: true });
  let r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_WEB_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  let d = await r.json().catch(() => ({}));
  if (!r.ok && /EMAIL_NOT_FOUND|INVALID_LOGIN_CREDENTIALS/.test(JSON.stringify(d))) {
    const r2 = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FB_WEB_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const d2 = await r2.json().catch(() => ({}));
    if (r2.ok) { r = r2; d = d2; }
  }
  if (!r.ok || !d.idToken) throw new Error('Worker could not sign in to Firebase.');
  botCache = { token: d.idToken, uid: d.localId, exp: Date.now() + (Number(d.expiresIn) || 3600) * 1000 };
  return botCache;
}
async function botWrite(env, writes) {
  const bot = await botLogin(env);
  const r = await fetch(`${FS_BASE.replace(/\/documents$/, '/documents:commit')}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bot.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
  });
  if (!r.ok) throw new Error(`Worker could not save (${r.status}). Is the SMS worker linked on the site?`);
}
const docName = (p) => `projects/${FB_PROJECT}/databases/(default)/documents/${p}`;

// Checks the Firebase token for real and that the person is an Admin or Fund staff.
async function verifyStaff(authHdr) {
  const idToken = authHdr.slice(7).trim();
  const uid = await lookupUid(idToken);
  if (!uid) return null;
  const link = await fsGet(`uids/${encodeURIComponent(uid)}`, idToken).catch(() => null);
  const memberId = sv(link, 'id');
  if (!memberId) return null;
  const m = await fsGet(`members/${encodeURIComponent(memberId)}`, idToken).catch(() => null);
  if (!m || sv(m, 'uid') !== uid) return null;
  const role = sv(m, 'role');
  const fundStaff = m.fund && m.fund.booleanValue === true && String(sv(m, 'title') || '').length > 0;
  return (role === 'admin' || fundStaff) ? { uid, memberId, role } : null;
}

// Works out which number the code goes to. Errors are shown to the person as they are.
async function resolveTarget(env, body) {
  const memberId = cleanMemberId(body.member_id);
  const purpose = String(body.purpose || '');
  if (!memberId) throw { status: 400, msg: 'Enter your Member ID.' };
  if (!['join', 'reset', 'phone'].includes(purpose)) throw { status: 400, msg: 'Unknown request.' };
  const m = await fsGet(`members/${encodeURIComponent(memberId)}`);
  if (!m) throw { status: 404, msg: 'That Member ID is not on the list. Check it, or ask the site admin.' };
  const joined = m.joined && m.joined.booleanValue === true;
  if (purpose === 'join' && joined) throw { status: 409, msg: 'That Member ID already has an account. Sign in instead.' };
  if (purpose === 'reset' && !joined) throw { status: 409, msg: 'That Member ID has no account yet. Tap Create account.' };
  if (purpose === 'phone') {
    // A signed-in member confirming a new number for their own account
    const uid = await lookupUid(body.idToken);
    if (!uid || sv(m, 'uid') !== uid) throw { status: 401, msg: 'Sign in again, then add your number.' };
    const phone = normalizeMaldivesPhone(body.phone);
    if (!phone) throw { status: 400, msg: 'Enter a valid Maldives mobile number (e.g. 7771234 or 9991234).' };
    return { memberId, purpose, phone };
  }
  const bot = await botLogin(env);
  const p = await fsGet(`phones/${encodeURIComponent(memberId)}`, bot.token).catch(() => { throw { status: 503, msg: 'SMS codes are not ready yet. Ask an admin to link the SMS worker.' }; });
  const phone = normalizeMaldivesPhone(sv(p, 'phone'));
  if (!phone) throw { status: 404, msg: 'No mobile number is listed for this Member ID yet. Ask an admin or the Media Coordinator to add your number.' };
  return { memberId, purpose, phone };
}

function limitOk(memberId, phone) {
  const key = memberId + '|' + phone;
  const wait = COOLDOWN_MS - (Date.now() - (lastSentAt.get(key) || 0));
  if (wait > 0) return { ok: false, retry: Math.ceil(wait / 1000) };
  const day = new Date().toISOString().slice(0, 10);
  const c = sentToday.get(memberId);
  if (c && c.day === day && c.n >= MAX_PER_DAY) return { ok: false, retry: 3600, daily: true };
  return { ok: true };
}
function noteSent(memberId, phone) {
  lastSentAt.set(memberId + '|' + phone, Date.now());
  const day = new Date().toISOString().slice(0, 10);
  const c = sentToday.get(memberId);
  sentToday.set(memberId, c && c.day === day ? { day, n: c.n + 1 } : { day, n: 1 });
}

async function sendCode(env, phone, keys, resendId) {
  // MsgOwl OTP API first; if that key can't use it, send our own code by plain SMS
  if (!restOtpStore.has(phone) || !keys.rest) {
    const out = resendId
      ? await msgOwl(MSGOWL_OTP_BASE, '/resend', { phone_number: phone, id: Number(resendId) }, keys.otp)
      : await msgOwl(MSGOWL_OTP_BASE, '/send', { phone_number: phone, code_length: 6 }, keys.otp);
    if (out.ok) { restOtpStore.delete(phone); return { id: out.data.id || resendId || null }; }
    if (!((out.status === 401 || out.status === 403) && keys.rest)) {
      throw { status: out.status, msg: (out.data && out.data.message) || `Could not send the code (${out.status})` };
    }
  }
  const code = gen6DigitCode(), sid = Date.now();
  const senderId = String(env.MSGOWL_SENDER_ID || 'NPRC').trim().slice(0, 11);
  const sms = await msgOwl(MSGOWL_REST_BASE, '/messages', { recipients: phone, sender_id: senderId, body: `Your NPRC verification code is ${code}. Valid for 5 minutes.` }, keys.rest);
  if (!sms.ok) throw { status: sms.status, msg: (sms.data && sms.data.message) || `Could not send the code (${sms.status})` };
  restOtpStore.set(phone, { id: sid, code, exp: Date.now() + REST_OTP_TTL_MS, tries: 0 });
  return { id: sid };
}

async function checkCode(phone, code, keys) {
  const rec = restOtpStore.get(phone);
  if (rec) {
    if (Date.now() > rec.exp) { restOtpStore.delete(phone); throw { status: 400, msg: 'Code expired. Tap Resend.' }; }
    rec.tries += 1;
    if (rec.tries > 5) { restOtpStore.delete(phone); throw { status: 429, msg: 'Too many wrong tries. Ask for a new code.' }; }
    if (rec.code !== code) throw { status: 400, msg: 'Wrong code. Try again.' };
    restOtpStore.delete(phone);
    return true;
  }
  const out = await msgOwl(MSGOWL_OTP_BASE, '/verify', { phone_number: phone, code }, keys.otp);
  if (!out.ok || !(out.data && out.data.status === true)) {
    throw { status: out.ok ? 400 : out.status, msg: (out.data && out.data.message) || 'Wrong or expired code. Try again.' };
  }
  return true;
}

// ---------- Daily Automated Birthday SMS (08:30 MVT / 03:30 UTC) ----------
function todayMvt() {
  const mvt = new Date(Date.now() + 5 * 3600 * 1000);
  const year = mvt.getUTCFullYear();
  const mo = String(mvt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(mvt.getUTCDate()).padStart(2, '0');
  const md = `${mo}-${day}`;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  const matchMds = (md === '03-01' && !isLeap) ? [md, '02-29'] : [md];
  return { year, md, matchMds };
}

async function runBirthdaySmsJob(env, opts = {}) {
  const dryRun = !!opts.dryRun;
  const restKey = env.MSGOWL_REST_API_KEY || env.MSGOWL_API_KEY || '';
  if (!restKey) throw new Error('Missing MSGOWL_REST_API_KEY secret for birthday SMS.');
  const bot = await botLogin(env);
  const { year, md, matchMds } = todayMvt();
  const senderId = String(env.MSGOWL_SENDER_ID || 'NPRC').trim().slice(0, 11);

  let clubName = 'Noonu Police Recreation Club';
  try {
    const settings = await fsGet('site/settings', bot.token);
    const nm = sv(settings, 'name');
    if (nm) clubName = String(nm).trim();
  } catch {}

  const docs = await fsList('birthdays', bot.token);
  const matches = [];
  for (const doc of docs) {
    const fields = doc.fields || {};
    const bMd = String(sv(fields, 'md') || '');
    if (!matchMds.includes(bMd)) continue;
    const memberId = String(doc.name || '').split('/').pop();
    if (!cleanMemberId(memberId)) continue;
    const name = String(sv(fields, 'name') || 'Member').trim();
    matches.push({ memberId, name, md: bMd });
  }

  const summary = {
    ok: true,
    dryRun,
    dateMvt: `${year}-${md}`,
    matched: matches.length,
    sent: [],
    alreadySent: [],
    noPhone: [],
    failed: [],
  };

  for (const m of matches) {
    // 1. Deduplicate: check bdaysms/{memberId} for current year
    const prev = await fsGet(`bdaysms/${m.memberId}`, bot.token).catch(() => null);
    if (prev && Number(sv(prev, 'year')) === year) {
      summary.alreadySent.push(m.memberId);
      continue;
    }
    // 2. Lookup verified mobile number in phones/{memberId}
    const phDoc = await fsGet(`phones/${m.memberId}`, bot.token).catch(() => null);
    const phone = normalizeMaldivesPhone(sv(phDoc, 'phone'));
    if (!phone) {
      summary.noPhone.push(m.memberId);
      continue;
    }
    const firstName = m.name.split(/\s+/)[0] || 'Member';
    const smsText = `Happy Birthday, ${firstName}! Wishing you a wonderful year ahead filled with health, happiness and success. — ${clubName}`;
    if (dryRun) {
      summary.sent.push({ memberId: m.memberId, masked: maskPhone(phone), body: smsText });
      continue;
    }
    // 3. Send SMS via MsgOwl REST API under club sender ID
    const res = await msgOwl(MSGOWL_REST_BASE, '/messages', {
      recipients: phone,
      sender_id: senderId,
      body: smsText.slice(0, 900),
    }, restKey);
    if (!res.ok) {
      summary.failed.push({ memberId: m.memberId, status: res.status, error: (res.data && res.data.message) || 'MsgOwl error' });
      continue;
    }
    // 4. Record yearly dedup marker so this member is never texted twice this year
    await botWrite(env, [{
      update: {
        name: docName(`bdaysms/${m.memberId}`),
        fields: {
          year: { integerValue: String(year) },
          md: { stringValue: md },
          phone: { stringValue: phone },
        },
      },
      updateTransforms: [{ fieldPath: 'at', setToServerValue: 'REQUEST_TIME' }],
    }]);
    summary.sent.push({ memberId: m.memberId, masked: maskPhone(phone) });
  }
  return summary;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runBirthdaySmsJob(env).catch((err) => {
        console.error('[nprc-bday-cron] failed:', err && err.message ? err.message : err);
      })
    );
  },

  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

    const keys = {
      rest: env.MSGOWL_REST_API_KEY || env.MSGOWL_API_KEY || '',
      otp: env.MSGOWL_OTP_API_KEY || env.MSGOWL_API_KEY || env.MSGOWL_REST_API_KEY || '',
    };

    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return json({ ok: true, service: 'nprc-msgowl-otp', configured: !!keys.otp, sms_configured: !!keys.rest, bot_configured: !!(env.OTP_BOT_EMAIL && env.OTP_BOT_PASSWORD) }, 200, origin);
    }
    if (request.method === 'GET' && path === '/bot-uid') {
      try { const b = await botLogin(env); return json({ ok: true, uid: b.uid }, 200, origin); }
      catch (e) { return json({ ok: false, error: e.message }, 503, origin); }
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405, origin);

    let body = {};
    try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400, origin); }

    try {
      // Direct or bulk SMS (Admin / Fund staff only)
      if (path === '/sms/send' || path === '/messages') {
        if (!keys.rest) return json({ ok: false, error: 'SMS service is not configured yet (missing MSGOWL_REST_API_KEY secret).' }, 503, origin);
        const authHdr = request.headers.get('Authorization') || '';
        if (!authHdr.startsWith('Bearer ') || authHdr.length < 40) return json({ ok: false, error: 'Admin authentication required to send SMS.' }, 401, origin);
        const staff = await verifyStaff(authHdr).catch(() => null);
        if (!staff) return json({ ok: false, error: 'Only Admins and Fund staff can send SMS.' }, 403, origin);
        const raw = Array.isArray(body.recipients) ? body.recipients : [body.recipients || body.phone_number || body.phone];
        if (raw.length > 300) return json({ ok: false, error: 'Too many recipients in one send (max 300).' }, 400, origin);
        const recips = [...new Set(raw.map(normalizeMaldivesPhone).filter(Boolean))];
        if (!recips.length) return json({ ok: false, error: 'No valid Maldives mobile numbers provided.' }, 400, origin);
        const msgBody = String(body.body || body.message || '').trim();
        if (!msgBody) return json({ ok: false, error: 'Message body is required.' }, 400, origin);
        const senderId = String(env.MSGOWL_SENDER_ID || 'NPRC').trim().slice(0, 11);
        const out = await msgOwl(MSGOWL_REST_BASE, '/messages', { recipients: recips.length === 1 ? recips[0] : recips, sender_id: senderId, body: msgBody.slice(0, 900) }, keys.rest);
        if (!out.ok) return json({ ok: false, error: (out.data && out.data.message) || `MsgOwl SMS failed (${out.status})`, details: out.data }, out.status, origin);
        return json({ ok: true, sent: recips.length, recipients: recips, data: out.data }, 200, origin);
      }

      // Manual trigger or dry-run of daily Birthday SMS job (Admin / Fund staff only)
      if (path === '/cron/birthdays') {
        const authHdr = request.headers.get('Authorization') || '';
        if (!authHdr.startsWith('Bearer ') || authHdr.length < 40) return json({ ok: false, error: 'Admin authentication required.' }, 401, origin);
        const staff = await verifyStaff(authHdr).catch(() => null);
        if (!staff) return json({ ok: false, error: 'Only Admins and Fund staff can trigger birthday SMS.' }, 403, origin);
        const result = await runBirthdaySmsJob(env, { dryRun: !!body.dryRun });
        return json(result, 200, origin);
      }

      if (!keys.otp) return json({ ok: false, error: 'SMS codes are not set up yet (missing MsgOwl key).' }, 503, origin);

      if (path === '/otp/start' || path === '/otp/resend') {
        const t = await resolveTarget(env, body);
        const lim = limitOk(t.memberId, t.phone);
        if (!lim.ok) return json({ ok: false, error: lim.daily ? 'Too many codes today for this Member ID. Try again tomorrow.' : `Please wait ${lim.retry}s before asking for another code.`, retry_after: lim.retry }, 429, origin);
        const sent = await sendCode(env, t.phone, keys, path === '/otp/resend' ? body.id : null);
        noteSent(t.memberId, t.phone);
        return json({ ok: true, id: sent.id, masked: maskPhone(t.phone) }, 200, origin);
      }

      if (path === '/otp/verify') {
        const code = String(body.code || '').replace(/\D/g, '');
        if (code.length < 4 || code.length > 8) return json({ ok: false, error: 'Enter the 6-digit code sent to your mobile.' }, 400, origin);
        const uid = await lookupUid(body.idToken);
        if (!uid) return json({ ok: false, error: 'Login check failed. Try again.' }, 401, origin);
        const t = await resolveTarget(env, body);
        await checkCode(t.phone, code, keys);
        const writes = [{
          update: { name: docName(`otpok/${t.memberId}`), fields: { uid: { stringValue: uid }, purpose: { stringValue: t.purpose }, phone: { stringValue: t.phone } } },
          updateTransforms: [{ fieldPath: 'at', setToServerValue: 'REQUEST_TIME' }],
        }];
        if (t.purpose === 'phone') {
          writes.push({
            update: { name: docName(`phones/${t.memberId}`), fields: { id: { stringValue: t.memberId }, phone: { stringValue: t.phone }, by: { stringValue: 'SMS check' } } },
            updateTransforms: [{ fieldPath: 'at', setToServerValue: 'REQUEST_TIME' }],
          });
        }
        await botWrite(env, writes);
        return json({ ok: true, verified: true, masked: maskPhone(t.phone) }, 200, origin);
      }

      return json({ ok: false, error: 'Not found' }, 404, origin);
    } catch (e) {
      const status = (e && e.status) || 500;
      return json({ ok: false, error: (e && (e.msg || e.message)) || 'Something went wrong. Try again.' }, status, origin);
    }
  },
};
