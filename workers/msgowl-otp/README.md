# NPRC MsgOwl SMS OTP Cloudflare Worker

Secure backend proxy between [noonuprc.com](https://noonuprc.com) and MsgOwl's OTP API (`https://otp.msgowl.com`), keeping your MsgOwl API key out of the public frontend code.

## Quick Setup (2 minutes)

### Option A: Cloudflare Dashboard (No CLI needed)
1. Open [Cloudflare Workers & Pages](https://dash.cloudflare.com) → **Create** → **Create Worker**.
2. Name the worker **`nprc-otp`** (so its URL is `https://nprc-otp.<your-subdomain>.workers.dev`).
3. Click **Deploy**, then **Edit Code** and paste the contents of `worker.js` → **Deploy**.
4. Go to **Settings → Variables and Secrets** → **Add**:
   - Type: **Secret**
   - Variable name: `MSGOWL_API_KEY`
   - Value: *(paste your MsgOwl OTP Access Key from MsgOwl Console)*
5. Save & test `https://nprc-otp.<your-subdomain>.workers.dev/health` — it should return `{"ok":true,"service":"nprc-msgowl-otp","configured":true}`.

### Option B: Wrangler CLI
```bash
cd workers/msgowl-otp
npx wrangler login
npx wrangler secret put MSGOWL_API_KEY
npx wrangler deploy
```

## Endpoints
- `GET  /health` — status check
- `POST /send` — `{ "phone_number": "9607771234" }` → sends 6-digit SMS OTP
- `POST /resend` — `{ "phone_number": "9607771234", "id": 1 }` → resends OTP
- `POST /verify` — `{ "phone_number": "9607771234", "code": "123456" }` → returns `{ "ok": true, "verified": true }`
