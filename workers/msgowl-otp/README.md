# NPRC SMS Worker (MsgOwl, Cloudflare Workers)

The worker sends SMS codes and is the only place that decides a code is right.

* Sign-up and password-reset codes go only to the mobile number an admin listed for that Member ID (private `phones/{id}` list).
* After a right code the worker writes `otpok/{memberId}` itself. The database rules only allow sign-up or a self-service reset when that record exists for the same new login.
* Bulk / fund SMS (`/sms/send`) only works for Admins and Fund staff.

## Secrets (Cloudflare → Workers & Pages → nprc-otp → Settings → Variables and Secrets)
| Name | Value |
|---|---|
| `MSGOWL_API_KEY` | MsgOwl key (already set) |
| `OTP_BOT_EMAIL` | an email for the worker's own login, e.g. `otp-bot@noonuprc.com` (no inbox needed) |
| `OTP_BOT_PASSWORD` | a long random password (20+ characters) |

## Turn it on (in this order)
1. Add the two `OTP_BOT_*` secrets, then paste `worker.js` into the worker and Deploy.
2. On the site, as admin: Profile → Members → **SMS codes** → **Link SMS worker**.
3. Admins add each member's mobile (open a member, type the number, or add `ID, name, mobile` lines).
4. Publish the new `firestore.rules` in Firebase.

## Endpoints
- `GET /health`, `GET /bot-uid`
- `POST /otp/start`  `{ member_id, purpose: "join"|"reset"|"phone", phone?, idToken? }`
- `POST /otp/resend` `{ member_id, purpose, id, phone?, idToken? }`
- `POST /otp/verify` `{ member_id, purpose, code, idToken, phone? }`
- `POST /sms/send` (Authorization: Bearer <Firebase ID token of an Admin / Fund staff>)
