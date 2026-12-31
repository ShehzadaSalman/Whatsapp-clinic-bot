# Meta / WhatsApp Cloud API setup

This guide walks through connecting the bot to the official WhatsApp Cloud API using the IDs you supplied:

| Item | Value |
| --- | --- |
| App ID | `1495714486086785` |
| WhatsApp Business Account (WABA) ID | `1713486973899780` |
| Phone Number ID | `1464380190100221` |
| Graph API version used by the bot | `v25.0` |

You need a Meta developer account, a Meta Business portfolio, and the WhatsApp product added to the app. Keep every secret in your own `.env` / hosting dashboard. Never paste tokens or app secrets into chat, tickets, screenshots, or git.

Official references (checked 31 December 2026):

- Access tokens and System Users: <https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens>
- Webhooks: <https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks>
- Status webhook reference: <https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status>
- App modes: <https://developers.facebook.com/documentation/development/build-and-test/app-modes>

---

## 1. Public HTTPS endpoint

Meta must reach your bot over HTTPS at a public hostname.

**Local development**

```bash
npm run dev                         # terminal 1: http://localhost:3000
cloudflared tunnel --url http://localhost:3000   # terminal 2: prints https://<random>.trycloudflare.com
# or: ngrok http 3000
```

Use `https://<public-host>/webhook` as the callback URL. Quick-tunnel URLs change every restart, so you must update the callback URL in the dashboard each time. Use a named tunnel or a deployed host for a stable URL.

**Deployed**

Use `https://<your-domain>/webhook` (see [`DEPLOYMENT.md`](DEPLOYMENT.md)).

**Verify your tunnel works from the public internet:**

```bash
curl "https://<public-host>/webhook?hub.mode=subscribe&hub.verify_token=$WHATSAPP_VERIFY_TOKEN&hub.challenge=test"
# test
```

If that returns `test`, the app side is ready for Meta.

---

## 2. App secret and verify token

1. In the App Dashboard, open your app (`1495714486086785`).
2. Go to **App settings → Basic**.
3. Copy **App secret** into `WHATSAPP_APP_SECRET` in `.env`. This is used only to verify the `X-Hub-Signature-256` HMAC on webhook POSTs. If you rotate the secret in the dashboard, update `.env` and restart.
4. Invent a random verify token and put it in `.env` as `WHATSAPP_VERIFY_TOKEN`, for example:

   ```bash
   openssl rand -hex 32
   ```

   You will type the same string into the App Dashboard in the next step. It is not a Meta-issued value.

---

## 3. System User long-lived access token

Do **not** use the temporary token shown in the API setup panel (it expires within hours). Create a System User token instead.

1. Open **Meta Business Suite → Settings → Users → System users** (or `https://business.facebook.com/settings/system-users`). Make sure the correct business portfolio is selected at the top.
2. Click **Add**, create a system user (for example `clinic-bot`), and choose **Admin** or **Employee**. An admin system user has broad default access; an employee system user needs explicit asset grants.
3. Click the new system user → **Assign assets**. Select your app (`1495714486086785`) and grant **Manage app** / full control. Click **Assign assets** to confirm. Reload if the app does not appear immediately.
4. Grant WhatsApp asset access:
   - **Admin system user:** by default it has access to accounts owned by/shared with the portfolio. You can leave this unless you want to restrict it.
   - **Employee system user:** assign **both** the **WhatsApp account** (WABA `1713486973899780`) and the **Messaging account** with **Full control** (or suitable Partial access). In **Meta Business Suite** the assignment does not cascade, so add the system user to each account explicitly. The Granting via API does cascade, but Meta treats that as interim behavior; do it in the UI to be safe.
5. In the System Users panel, with the system user selected, click **Generate token**.
6. Select your app and choose the token expiration. For a test setup, Meta documents selecting **60 days**. (See the outdated-docs note below.)
7. Add these three permissions:

   - `business_management`
   - `whatsapp_business_management`
   - `whatsapp_business_messaging`

8. Click **Generate token** and copy it once into `WHATSAPP_TOKEN` in `.env`. Store it in your hosting provider's secret manager for production.

**Minimum permissions:** the three permissions above. Of these, `whatsapp_business_messaging` is what sends messages, and `whatsapp_business_management` is what allows template/webhook management calls you might make with the same token. The bot itself only uses the token for the send endpoint. Do not add unrelated permissions.

**Expiry:** treat the token as long-lived but not literally eternal. Generate it with whichever expiry your setup needs, record the date, and rotate before it expires. The bot does not auto-refresh tokens; an expired token shows up as a failed send (typically an authentication error in the logs and in WhatsApp Manager).

**Verify the token has the phone number:**

```bash
curl -s "https://graph.facebook.com/v25.0/1464380190100221?fields=display_phone_number,verified_name,quality_rating" \
  -H "Authorization: Bearer $WHATSAPP_TOKEN"
```

You should see the number details, not an error about permissions. (Requires the token to be exported into your shell; do not paste it into shared tools.)

---

## 4. Subscribe your app to the WABA

Webhook events only arrive for a WABA that your app is subscribed to. The App Dashboard configuration page usually subscribes the app automatically when you save the callback; if verification succeeds but no events arrive, subscribe explicitly:

```bash
curl -s -X POST "https://graph.facebook.com/v25.0/1713486973899780/subscribed_apps" \
  -H "Authorization: Bearer $WHATSAPP_TOKEN"
```

Expected: `{"success":true}`. To check: `GET` the same URL.

Also confirm under **WhatsApp → API Setup** that phone number `1464380190100221` is active for the app and, for testing, that your personal phone is in the **To** recipient list (and the test number's allowlist, if applicable).

---

## 5. Configure the webhook in the App Dashboard

1. Open **App Dashboard → WhatsApp → Configuration** (older menus: **WhatsApp → Settings**).
2. Under **Webhook**, click **Edit**.
3. **Callback URL:** `https://<public-host>/webhook`
4. **Verify token:** the same random string in `WHATSAPP_VERIFY_TOKEN`.
5. Click **Verify and save**. The dashboard sends `GET /webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...`; the bot echoes the challenge when the token matches.
6. Click **Manage** next to Webhook fields and subscribe to at least:
   - `messages` — inbound customer messages **and** delivery/read/failed statuses.
7. Save.

If verification fails, check the server is running and publicly reachable, the URL ends in `/webhook`, the verify token matches exactly, and no proxy is stripping query parameters. Recent Meta docs mention that apps can also be subscribed to a WABA via `subscribed_apps`; both the dashboard subscription and the WABA subscription can matter. The bot logs `webhook_verified` on success.

---

## 6. Real webhooks vs. Live mode (do you have to publish the app?)

"Publishing" gets used for two different things:

1. **Switching the app from Development to Live mode.**
2. **Public listing / App Review / Business Verification.**

What actually matters for this bot:

- **Real customer webhooks need the app in Live mode and subscribed to the WABA.** In **Development mode**, Meta delivers only limited events and primarily supports roles/testers and dashboard-initiated tests. If real messages from non-role users or real status webhooks do not arrive, check **App Dashboard → App settings → Basic → App Mode** and switch to **Live** once the app has the required privacy/settings in place. Meta's App Dashboard will show any go-live checklist.
- **Your own test number** (`1464380190100221`) can be used in Development mode for testing with numbers added to the allowed recipient list, as long as the app is subscribed to the WABA. If you see inbound messages in the dashboard's webhook log but not at your server, verify the tunnel and the subscription.
- **Public listing and App Review are separate.** A business using its own app, its own WABA, and its own phone number for its own receptionist usually does not need a public App Center listing. Production access levels for some features depend on Business Verification and/or App Review; follow Meta's checklist shown for your app. Do not assume "Live" alone grants every feature.

**Bottom line:** the app must be in Live mode (not Development) for dependable real webhook delivery to outside users. It does not need to be publicly listed in the App Center for this private, single-business deployment.

---

## 7. Create the two message templates

Outside the 24-hour customer service window you may only send approved templates. This bot uses two templates in edge cases:

### 7.1 `staff_handover` — alert the clinic's staff WhatsApp number

Create in **WhatsApp Manager → Account tools → Message templates → Create template**:

| Field | Value |
| --- | --- |
| Name | `staff_handover` (or whatever you set in `STAFF_HANDOVER_TEMPLATE_NAME`) |
| Category | Utility |
| Language | English (US) → `en_US` (or set `STAFF_HANDOVER_TEMPLATE_LANGUAGE`) |
| Body | `Staff attention needed for customer {{1}}. Reason code: {{2}}. Open WhatsApp to view and reply to this chat.` |

The bot fills `{{1}}` with the internal reference (for example `U7`) and `{{2}}` with the reason code (`human_requested`, `medical_advice`, `out_of_scope`, `uncertain`, `emergency`, `ai_error`). No phone number, name, or message content is placed in the template.

Wait for **Approved** status. Templates can take some minutes; if rejected, check category/wording against Meta's template rules.

### 7.2 `clinic_update` — safety net for a closed customer window

Normal replies are triggered by a fresh inbound message, so they are always free-form and inside the 24-hour window. If a reply is somehow due after the window closed, or Meta rejects a free-form send with error `131047`, the bot sends this approved static template instead:

| Field | Value |
| --- | --- |
| Name | `clinic_update` (or `OUTSIDE_WINDOW_TEMPLATE_NAME`) |
| Category | Utility |
| Language | English (US) → `en_US` (or `OUTSIDE_WINDOW_TEMPLATE_LANGUAGE`) |
| Body | `Thank you for contacting Candibly Demo Clinic. Please send us a message here and our reception team will assist you.` |

The template must have zero variables. The bot does not put reply text into the template.

> Both templates are optional for a first inbox-only test: the staff WhatsApp channel is optional if you configure `STAFF_ALERT_WEBHOOK_URL`, and the window template is a fallback. Set them up before production use.

---

## 8. Staff notifications

Choose at least one channel:

- **`STAFF_ALERT_WEBHOOK_URL` (recommended):** any endpoint that accepts JSON via POST (Slack/Discord workflow webhooks, an automation platform, or your own endpoint). Works regardless of WhatsApp windows. Add `STAFF_ALERT_WEBHOOK_TOKEN` if your endpoint expects `Authorization: Bearer ...`.
- **`STAFF_WHATSAPP_NUMBER`:** a staff member's WhatsApp number in international digits without `+`. The bot sends a free-form alert if that number messaged the business within 24 hours, otherwise it sends the approved `staff_handover` template. If you are using the Meta test number, add the staff number to the allowed recipient list.

The payload contains only the internal customer ref, reason code, language, timestamp, and a note. It never contains the customer's phone number, name, or message text. If a send fails, the failure is logged and does not pause/undo the handover.

---

## 9. Test the connection

1. Confirm `.env` has all required values and the server restarted after editing `.env`.
2. `curl http://localhost:3000/health` → `{"status":"ok"}`.
3. Send a WhatsApp message from an allowlisted phone to the business number. Try `hello`.
4. Check the server log for `inbound_message_received` / `webhook_...` entries and for `outbound_message_sent`.
5. Send an ordinary reply and watch for status webhooks; the database records `accepted → sent → delivered → read`.
6. Follow [`MANUAL_TEST_SCRIPT.md`](MANUAL_TEST_SCRIPT.md) for the complete acceptance pass.

If nothing arrives:

- Is the tunnel running and pointing at the port from `PORT`?
- Does the dashboard webhook show recent deliveries and their HTTP response codes?
- Is the app subscribed to WABA `1713486973899780` (`subscribed_apps`)?
- Is the app in the mode required for real events (see section 6)?
- Did you message the business number `1464380190100221`'s linked display number, from an allowlisted phone?
- Check `LOG_LEVEL=debug` temporarily. Logs contain no message contents or full phone numbers, so they are safe to inspect.

---

## 10. Outdated Meta-doc assumptions (as of 31 December 2026)

| Older assumption found in blogs/tutorials | Current official documentation | How this project handles it |
| --- | --- | --- |
| Every WhatsApp user has a phone-based `wa_id`; send payloads always use `to`. | Webhooks can identify users by business-scoped `user_id` / `from_user_id` (BSUID). `wa_id` / `from` can be omitted when a user has only a username. Sends can use `recipient` instead of `to`. | Code stores both identifiers, merges them when both arrive, tolerates a missing phone, and sends using `to` or `recipient` accordingly. |
| Status webhooks always include `contacts` and `recipient_id`. | Failed status payloads omit `contacts`; BSUID sends can omit `recipient_id`. Correlate by `statuses[].id`. | Status handling keys on `statuses[].id` only. |
| Webhook statuses arrive in order. | Sent/delivered/read/failed events can arrive out of order; a "read" can imply "delivered". | The DB stores the furthest-along status; `failed` is sticky and never overwritten. |
| Retry every failed Graph API call. | `131031` is an account-integrity/restriction error (HTTP 403), not a transient failure. Retrying hides the policy issue. | `131031` is never retried, is logged as `CRITICAL`, and failed statuses carrying it are recorded with code and details. |
| The latest Graph API version is v20/v21. | `v25.0` was requested and remains valid; Meta's current version at the time of writing is newer (v27.0). Versions have sunset dates. | `WHATSAPP_API_VERSION=v25.0` by default and is configurable in `.env`. Check the Graph API changelog before changing. |
| A System User token is "permanent" and never expires. | Meta calls System User tokens long-lived but its token generator asks for an expiration preference and recommends 60 days for test systems. | Treat the token as long-lived but rotate before expiry; the app does not auto-refresh. |
| Assigning the app to a System User is enough. | Meta now distinguishes **WhatsApp accounts** and **Messaging accounts**; both need asset access. Meta Business Suite does not cascade the grant; the API cascade is described as interim. | Setup instructions grant access to both accounts in Business Suite. |
| Development-mode apps receive all real webhooks. | Development mode limits permissions/features to role users and does not deliver some webhooks. Live mode is needed for real events. | The guide tells you to switch to Live for real usage. |
| Sending an API message means it was delivered. | The send response only means Meta accepted the message; actual delivery/read/failure is reported by status webhooks. | Status webhooks update the `outbound_messages` table by wamid; failures are logged with error code/details. |
| Free-form messages can be sent any time. | Free-form ("service") messages are only allowed inside the 24-hour customer service window; outside it, an approved template is required. | Messaging layer checks the window before every reply and falls back to the `clinic_update` template. If Meta still answers `131047`, it retries once as the template. |
| A webhook endpoint may return non-200 while it works. | Meta retries non-200 responses (for up to 7 days) and can duplicate events. | `/webhook` verifies the signature, returns `200 EVENT_RECEIVED` immediately, then processes asynchronously with persistent message-ID dedupe. |
| Test numbers can message unlimited recipients. | Meta's test-number allowlist is limited; user reports put it at up to 5 recipients in some versions, but the current limit should be confirmed in the App Dashboard's API Setup page. | Use an allowlisted number for testing; do not assume a fixed limit. |
| The API Setup panel's token is fine for a server. | That token is a short-lived user token. A System User token is the documented choice for server automation. | Setup uses a System User token. |

---

## 11. Common error codes you may see in logs

| Code | Meaning | Action |
| --- | --- | --- |
| `131047` | Re-engagement / 24-hour window closed | The bot falls back to the approved template automatically. If both fail, the customer must message first. |
| `131031` | Account restricted / integrity issue | **Do not retry.** Check WhatsApp Manager → Account Health / Policy Enforcement. The log line is marked `CRITICAL`. |
| `131026` | Message undeliverable | Usually recipient has no WhatsApp or has not accepted terms / device issue. Not retried. |
| `130429` | Rate limit hit | Retried with exponential backoff within the configured limit. |
| `131056` | Pair rate limit (business-initiated messages to the same user) | Retried with backoff; reduce simultaneous sends to the same number. |
| `190` / `102` | Invalid/expired token | Regenerate the System User token and update `WHATSAPP_TOKEN`. |
| HTTP 5xx | Meta-side temporary error | Retried with exponential backoff up to `WHATSAPP_MAX_RETRIES`. |

See Meta's error-code reference for the full list: <https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes>.
