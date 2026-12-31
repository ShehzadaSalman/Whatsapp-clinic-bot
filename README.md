# Candibly Demo Clinic — WhatsApp Receptionist Bot

A complete, runnable clinic receptionist for **Meta's official WhatsApp Cloud API**, built with **Node.js, TypeScript, Express, SQLite, and a swappable AI provider**.

It greets patients, answers only from clinic data, books / reschedules / cancels appointments, checks live availability, prevents double-booking in the database, confirms details before saving, replies in **English / Urdu / Roman Urdu**, and hands the chat to a human when asked or unsure. No credentials are included in this project; `.env` is gitignored.

**It runs with no AI provider at all.** `AI_PROVIDER=none` (the default in `.env.example`) selects a built-in deterministic language/intent analyzer, so the bot needs no `AI_API_KEY` and no message text leaves the server. You can switch to OpenAI, Anthropic or Gemini later by changing `AI_PROVIDER` and adding `AI_API_KEY` — nothing else changes.

> The clinic name, address, doctors, services, prices and hours are clearly labelled demo data. Replace them in `clinic.config.json` before any real use.

---

## 1. What is included

- `GET /webhook` verification and `POST /webhook` with raw-body HMAC-SHA256 signature checking in constant time.
- Immediate `200` acknowledgement, then ordered background processing of every `value.messages` and `value.statuses` event.
- Persistent dedupe of inbound message IDs, so Meta retries never book twice or send duplicate replies.
- Delivery/read/failed status tracking: furthest-along status wins, `failed` is sticky, late/out-of-order events are safe, and failed statuses are logged with error code/details. `131031` is logged as `*** CRITICAL ***` and **never retried**.
- Customer identity by phone `wa_id`/`from` **and/or** business-scoped `user_id`/`from_user_id` (BSUID), including BSUID-only customers with no phone number. Sends use `to` when a phone exists and `recipient` otherwise.
- 24-hour customer service window enforcement: free-form replies only inside it, approved template fallback outside it (and when Meta rejects a send with `131047`).
- Bounded exponential-backoff retries for documented temporary WhatsApp send errors; permanent errors and `131031` are not retried.
- Hybrid chat: predefined options at every step (name, service, date, time, reason, confirmation), a Back option on each of them, and typed messages accepted throughout.
- Booking, rescheduling, cancellation, multiple-appointment selection, free-slot offering, and DB-level double-booking protection.
- Human handover that pauses auto-replies until staff explicitly resume the chat, with staff notification through a webhook and/or WhatsApp alert.
- Emergency and medical-advice safety paths, AI-failure handover, unsupported-media reply asking for text.
- English, Urdu and Roman Urdu reply catalogues.
- Admin CLI for listing conversations, clearing a pause, and per-person privacy deletion.
- Automatic deletion of chat data after 30 days (configurable); appointments are kept.
- Works with **no AI provider** (built-in rule-based analyzer for English, Roman Urdu and Urdu) or with a swappable hosted model (OpenAI / Anthropic / Gemini).
- 160 automated tests covering the required behaviours, using fake AI/WhatsApp/staff transports (no network needed).

---

## 2. Demo assumptions (configurable)

Because clinic placeholders were not supplied, these defaults live in [`clinic.config.json`](clinic.config.json):

| Item | Default |
| --- | --- |
| Clinic name | Candibly Demo Clinic |
| Timezone | `Asia/Karachi` |
| Hours | Monday–Saturday, 9:00 AM–7:00 PM; closed Sunday |
| Appointment length | 30 minutes, starting on the hour/half-hour |
| Address | 12-A, Main Boulevard, Gulberg III, Lahore, Pakistan |
| Doctors | Dr. Ayesha Khan (General Physician), Dr. Bilal Ahmed (Dentist) |
| Services & prices (PKR) | General consultation 2,000; Dental check-up and cleaning 3,000; Tooth extraction 5,000; Minor wound dressing 1,500 |
| Capacity | One appointment per time slot clinic-wide (no per-doctor calendars) |
| Languages | `en`, `ur`, `roman_ur` |

Change any value in `clinic.config.json` and restart. No code changes are needed for name, address, hours, doctors, services, prices, appointment length or timezone.

---

## 3. Quick start (local)

**Prerequisites:** Node.js **24 LTS recommended** (`.nvmrc` pins 24; minimum 22, tested on Node 24.18 / npm 11.16), npm, and a C/C++ build toolchain if a prebuilt `better-sqlite3` binary is unavailable. For local webhooks, install `cloudflared` or `ngrok`.

```bash
cd clinic-receptionist-bot
npm install
cp .env.example .env
# Open .env in your editor and fill the blank secrets yourself.
# Never paste secrets into chat, tickets, screenshots or commits.

npm test           # 160 tests, no network (no AI key needed either)
npm run typecheck
npm run dev        # http://localhost:3000
```

In a second terminal, expose port 3000 over HTTPS:

```bash
cloudflared tunnel --url http://localhost:3000
# or: ngrok http 3000
```

Your Meta callback URL is then `https://<public-host>/webhook`. Follow **[docs/META_SETUP.md](docs/META_SETUP.md)** for the app dashboard, System User token, webhook fields, templates, allowlisted testers and Live mode.

Useful checks:

```bash
curl http://localhost:3000/health
# {"status":"ok"}

curl "http://localhost:3000/webhook?hub.mode=subscribe&hub.verify_token=$WHATSAPP_VERIFY_TOKEN&hub.challenge=hello"
# hello
```

For production build/run:

```bash
npm run build
npm start          # node dist/server.js
```

---

## 4. Environment variables

Copy [`.env.example`](.env.example) to `.env`. Required values are blank on purpose.

### Required

| Variable | Purpose |
| --- | --- |
| `WHATSAPP_TOKEN` | System User access token with WhatsApp permissions. Generate it yourself; see `docs/META_SETUP.md`. |
| `WHATSAPP_APP_SECRET` | App secret from App Dashboard → App settings → Basic. Used only for webhook signature verification. |
| `WHATSAPP_VERIFY_TOKEN` | Random string you invent. Must match the Verify token entered in the App Dashboard. `openssl rand -hex 32` works well. |
| `WHATSAPP_PHONE_NUMBER_ID` | Prefilled: `1464380190100221` (used in the send endpoint). |

`AI_API_KEY` is **not** required when `AI_PROVIDER=none` or `AI_ENABLED=false`. It is required only for the hosted providers (`openai`, `anthropic`, `gemini`), and the app tells you at startup if it is missing.

### Identifiers already prefilled

| Variable | Value | Note |
| --- | --- | --- |
| `WHATSAPP_WABA_ID` | `1713486973899780` | Parent WhatsApp Business Account ID. Loaded for reference and used in the manual `subscribed_apps` / template commands in `docs/META_SETUP.md`; sends use the phone number ID. |
| `WHATSAPP_APP_ID` | `1495714486086785` | Reference only. |
| `WHATSAPP_API_VERSION` | `v25.0` | Graph API version used for sends. |

### AI provider

| Variable | Values / default | Notes |
| --- | --- | --- |
| `AI_PROVIDER` | `none`, `openai`, `anthropic`, `gemini` (code default when unset: `openai`; `.env.example` sets `none`) | `none` runs the built-in rule-based analyzer (`src/local-ai.ts`, reported model `local-rules`) with **no** API key and no external requests. The others call the vendor over raw HTTP (OpenAI Chat Completions, Anthropic Messages, Gemini `generateContent`); no vendor SDK is required. |
| `AI_ENABLED` | `true` (default) / `false` | `false` is a shorthand for `AI_PROVIDER=none` when `AI_PROVIDER` is not set. |
| `AI_API_KEY` | Required for `openai` / `anthropic` / `gemini` | Not needed (and ignored) for `none`. |
| `AI_MODEL` | `gpt-4.1-mini` / `claude-sonnet-5-6` / `gemini-2.5-flash` | Override with any model your provider account can use. |
| `AI_BASE_URL` | Provider default | Override only for a compatible gateway/proxy. OpenAI default `https://api.openai.com/v1`; Anthropic `https://api.anthropic.com`; Gemini `https://generativelanguage.googleapis.com` (no trailing slash). |

#### No-AI mode (`AI_PROVIDER=none`)

Both modes share the same architecture: the analyzer only **classifies** the message (language, intent, and any name, reason, date, time, numbered choice, FAQ topic, handover or emergency flag). Every reply, clinic fact, slot list, confirmation and database write is produced by the same deterministic engine and templates in both modes.

The local analyzer is deliberately conservative:

- **Deterministic rules, all three languages.** Roman Urdu and Urdu-script dates/times (`kal`, `parson`, `subah/shaam`, `10 baje`, `کل صبح 10 بجے`), English dates/times (`tomorrow 3pm`, `07/01 at 4pm`, `Friday 11am`), explicit names (`my name is …`, `mera naam …`, `میرا نام …`, `book for my son Ali`), reasons (`fever`, `bukhar`, `بخار`, `dental checkup`), yes/no and cancel-negation phrases (`don't cancel`, `cancel nahi karna`), numbered/ordinal choices (`1`, `the second one`, `do wala`).
- **Only bookable slots are offered** by the engine, never by the analyzer. A plain `4pm` reply, an out-of-hours time, or a time on Sunday goes through the same validation and free-slot offering as in AI mode.
- **Conservative fallback.** If the analyzer is not confident it leaves the fields empty. The engine then asks the same question again, and offers a human after two failed attempts in a row. A question the clinic facts do not cover is never stored as a name or reason.
- **Safety first.** Emergency, medical-advice, human-request and out-of-scope checks are deterministic regex rules and run before anything else, identically in both modes.

Limitations of no-AI mode: it understands the phrasings its rules cover. Free-form messages with unusual wording, heavy spelling mistakes, or mixed scripts may be asked again or offered a human. If you need broader natural-language coverage, set a hosted provider and key — the rest of the bot behaves the same.

### Staff handover notifications

| Variable | Required? | Purpose |
| --- | --- | --- |
| `STAFF_ALERT_WEBHOOK_URL` | Recommended | HTTPS (or HTTP) endpoint that receives a small JSON alert. This is the most reliable alert channel for a demo because it does not depend on the 24-hour window. |
| `STAFF_ALERT_WEBHOOK_TOKEN` | Optional | Sent as `Authorization: Bearer <token>` to the staff webhook. |
| `STAFF_WHATSAPP_NUMBER` | Optional | Staff WhatsApp number in international digits (no `+`). Must be allowlisted by Meta if you use the test number. |
| `STAFF_HANDOVER_TEMPLATE_NAME` | Default `staff_handover` | Approved template with two body variables: `{{1}}` customer ref (e.g. `U7`), `{{2}}` reason code. Used only when the staff WhatsApp window is closed. |
| `STAFF_HANDOVER_TEMPLATE_LANGUAGE` | Default `en_US` | Template language code. |

Staff webhook payload (no message content, no phone number, no name):

```json
{
  "event": "human_handover_required",
  "customerRef": "U7",
  "reason": "human_requested",
  "language": "en",
  "at": "2026-12-31T08:00:00.000Z",
  "autoRepliesPaused": true,
  "note": "Open WhatsApp Manager or the WhatsApp Business app to view and answer this chat."
}
```

Typical reason codes are `human_requested`, `medical_advice`, `out_of_scope`, `uncertain`, `emergency`, `ai_error`. The AI-flagged reasons are sanitized to lower-case `a-z`/underscore tokens before they are stored or sent.

If neither staff channel is configured, handover still pauses the bot, and a clear `staff_notification_unconfigured` error is logged at startup and on each handover.

### Window safety-net template

| Variable | Default | Purpose |
| --- | --- | --- |
| `OUTSIDE_WINDOW_TEMPLATE_NAME` | `clinic_update` | Approved static (zero-variable) template used only if a reply is due while the customer's 24-hour window is closed. Normal replies are triggered by a fresh inbound message and are therefore free-form. |
| `OUTSIDE_WINDOW_TEMPLATE_LANGUAGE` | `en_US` | Template language code. |

### Runtime

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port. Railway/Render set this automatically. |
| `HOST` | `0.0.0.0` | Interface to bind. Use `127.0.0.1` on a VPS behind Caddy/Nginx. |
| `DB_PATH` | `./data/clinic.db` | SQLite file. Directory is created automatically. Use a persistent disk in production. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. `critical` lines are always emitted unless `silent`. |
| `DATA_RETENTION_DAYS` | `30` | Days before chat data is permanently deleted. Appointments are kept. Positive integer. See [section 8](#8-admin-and-per-person-deletion). |
| `CLINIC_CONFIG_PATH` | `./clinic.config.json` | Path to clinic facts. |
| `WHATSAPP_MAX_RETRIES` | `3` | Retries after the first send attempt for temporary errors only. |
| `WHATSAPP_RETRY_BASE_MS` | `500` | Base delay; delays are base × 2^attempt. |

---

## 5. How the bot works

```text
Meta POST /webhook
  → verify HMAC over raw bytes
  → 200 EVENT_RECEIVED immediately
  → in-process queue, payloads processed in order
      → statuses: record only (never reply, never retry)
      → messages: identity (wa_id and/or BSUID) → dedupe by message ID
          → human mode? ignore
          → tap?  ConversationEngine.handleTap (by option ID, no analyzer)
          → text? ConversationEngine.handleText (analyzer fills fields)
          → anything else: ask for text
          → send replies (text inside 24h window, template outside)
          → handover result? pause conversation, then notify staff
```

**The analyzer (hosted model or built-in local rules) is only the language-understanding layer.** It classifies the message and extracts fields (name, service, reason, clinic-local date/time, menu choice, FAQ topic, handover/emergency flags). **All customer-facing replies, clinic facts, slot lists, confirmations and booking writes are generated and validated by application code.** Any model `reply` field is ignored, so nothing can invent a price, doctor, hour or availability.

**Booking:** needs name, service, date, time and reason, in that order. The bot skips whatever the customer already gave and asks for one missing field at a time. Dates and times are checked in code against the schedule, the current time and booked slots as soon as they are given; if one is not free, the bot lists only free slots from that day or the next day with space. It shows a full summary and saves only after the customer taps **Yes** or types a clear confirmation (`yes`, `haan`, `ji`, `theek hai`, etc.). A changed detail forces a new summary.

**Menus:** the main menu has three buttons.

- **Book appointment** starts a booking.
- **My appointments** lists upcoming appointments, with Reschedule and Cancel.
- **Help & info** lists hours, prices, services, doctors, address, appointment length and **Talk to a person**.

**Options at each booking step:** every step can be answered by tapping.

- **Name:** the customer's WhatsApp profile name and names from earlier bookings, plus "Another name" to type one. A customer with neither is asked to type a name.
- **Service:** `services` in `clinic.config.json`.
- **Date:** days with free slots in the next 30 days.
- **Time:** free slots on that day.
- **Reason:** `reasons` in `clinic.config.json` (text in all three languages), plus "Other reason" to type one. Remove `reasons` to always ask for a typed reason.

**Back:** goes back one page of a long list, then one question at a time, keeping the other answers. From the first question it returns to the menu. Typing `back`, `0` or `wapas` does the same, and `menu` returns to the main menu from anywhere. Leaving for a menu discards an unfinished request; saved appointments are not affected.

**Option IDs:** taps carry an ID (`menu:book`, `info:hours`, `service:tooth-extraction`, `date:2026-01-06`, `slot:<UTC ms>`, `appointment:<id>`, `confirm:yes:<token>`, `more:time:1`, `back:time`, `human:yes`) and are handled by that ID only. The confirm token is a hash of the summary, so a button on an old summary cannot confirm details that have changed. WhatsApp allows ten list rows, so longer lists show eight options plus "More options" and Back. Options are also numbered in the message text; typing an option's number or title is the same as tapping it.

**Saved chat state:** the `conversations` row holds the flow (intent, name, service, date, time, reason, offered options), the last question asked, the number of failed attempts in a row, and the WhatsApp profile name used as a suggestion.

**Questions during a booking:** the bot sends the answer from clinic facts, then repeats the open question. If the clinic facts do not cover it, the bot says so and continues.

**Not understood:** the first time, the bot asks again. After two in a row it offers **Talk to a person** or **Keep going**; the booking so far is kept and the chat is only handed over if the customer accepts.

**Hosted AI output:** OpenAI, Anthropic and Gemini are sent one strict JSON schema (`analysisSchema` in `src/ai.ts`) in which every field is required and nullable, so unknown values come back as `null`. Code then drops any name the customer did not write and any service not in `clinic.config.json`. A gateway set through `AI_BASE_URL` must support JSON-schema output.

**Double-booking:** SQLite has a partial unique index on `appointments(starts_at) WHERE status = 'booked'`. Application checks are user-friendly; the index is the final guard, including a race where someone takes an offered slot before the customer picks it. Cancelled rows free the slot.

**Reschedule / cancel:** finds the customer's upcoming booked appointments. One appointment goes straight to the next step; several produce a list to choose from. Reschedule keeps the existing name, service and reason and asks for a new date and time; cancel asks for explicit confirmation.

**Handover:** explicit human request, medical-advice question, out-of-scope request, a question outside the clinic facts when no booking is in progress, an accepted offer of a human after two failed attempts, emergency, or AI failure. The chat is switched to `human` mode and the active flow is cleared before notifying staff. Inbound messages are still deduped and recorded, but no AI call and no auto-reply happens until staff run `resume`.

**Safety:** emergency phrases are checked deterministically before the AI call (English, Roman Urdu and Urdu patterns), then again from the AI flag. Emergencies get a message directing the person to local emergency services (Rescue 1122 in Pakistan) and are handed to staff. Diagnosis/medicine/dosage/test-interpretation requests are refused and handed over.

**Language:** the AI returns `en`, `ur` or `roman_ur`; the conversation stores it and all templates render in that language. A clearly written different language switches the conversation language on the next turn.

**Privacy in logs:** logs contain event names, internal user refs, message IDs (not message text), status/code values, and masked identifiers only in the admin CLI. They never contain phone numbers, names, reasons, full message contents, tokens or API keys.

---

## 6. Project structure

```text
clinic-receptionist-bot/
├── .env.example                 # All env vars, blank secrets, comments (safe to commit)
├── .gitignore                   # Ignores .env, data/, SQLite files, node_modules, dist
├── .nvmrc                       # Pins Node.js 24 LTS for local/Railway/Render builds
├── README.md                    # This file
├── clinic.config.json           # Editable demo clinic facts and schedule
├── package.json                 # Scripts and dependencies
├── package-lock.json            # Locked dependency tree
├── tsconfig.json                # TypeScript 7 / Node16 CommonJS build config
├── docs/
│   ├── META_SETUP.md            # Meta app, token, webhook, templates, Live mode, outdated docs
│   ├── DEPLOYMENT.md            # Railway, Render, VPS (Caddy + systemd), backups
│   └── MANUAL_TEST_SCRIPT.md    # Phone-based acceptance script
├── src/
│   ├── server.ts                # Entry point: wires dependencies, listens, graceful shutdown
│   ├── app.ts                   # Express app: /health, GET/POST /webhook, raw-body verification
│   ├── config.ts                # Env + clinic.config validation and typed AppConfig
│   ├── types.ts                 # Shared domain types (Flow, User, Appointment, AI result…)
│   ├── logger.ts                # Structured logger; critical() for 131031
│   ├── signature.ts             # HMAC-SHA256 verification with timingSafeEqual
│   ├── processor.ts             # Webhook parsing, dedupe, statuses, reply sending, handover pause
│   ├── engine.ts                # Deterministic conversation state machine and slot logic
│   ├── ai.ts                    # AiClient interface, normalization, OpenAI/Anthropic/Gemini HTTP client
│   ├── local-ai.ts              # Built-in no-AI analyzer (AI_PROVIDER=none): rules for EN/Roman Urdu/Urdu
│   ├── messages.ts              # English, Urdu and Roman Urdu reply catalogues
│   ├── time.ts                  # Luxon timezone, slot generation, 24h-window helpers
│   ├── db.ts                    # SQLite schema, users, flows, appointments, statuses, deletion
│   ├── retention.ts             # Scheduled purge of chat data older than DATA_RETENTION_DAYS
│   ├── whatsapp.ts              # Cloud API sends, BSUID recipient, retries, 131031 rule
│   ├── messaging.ts             # 24h-window enforcement and template fallback
│   ├── staff.ts                 # Staff webhook + staff WhatsApp alerts
│   └── admin.ts                 # CLI: list, resume, privacy delete
└── tests/
    ├── helpers.ts               # In-memory DB harness, fake AI, fake fetch, payload builders
    ├── webhook.test.ts          # GET verification, signatures, raw body, ack then process
    ├── inbound-status.test.ts   # Dedupe, BSUID-only, unsupported media, status progression, 131031
    ├── retry.test.ts            # Temporary retries, backoff limit, no retry for 131031/permanent
    ├── messaging-window.test.ts # 24h window, template fallback, 131047 fallback, staff alerts
    ├── booking.test.ts          # Booking, explicit yes, changes, double-booking, reschedule, cancel
    ├── hybrid.test.ts           # Buttons, lists, one-message booking, mid-booking questions, changes, human offer, JSON schema
    ├── retention.test.ts        # 30-day chat purge, appointments kept, startup job, config
    ├── safety-language.test.ts  # Languages, grounded FAQ, handover, pause/resume, emergency, privacy
    └── local-ai.test.ts         # No-AI analyzer unit tests + full conversations with no external provider
```

---

## 7. Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run with `tsx watch` from TypeScript source. |
| `npm run build` | Compile `src/` to `dist/` with TypeScript. |
| `npm start` | Run compiled `dist/server.js`. |
| `npm run typecheck` | Strict TypeScript check, no emit. |
| `npm test` | Run all Vitest tests once. |
| `npm run test:watch` | Vitest watch mode. |
| `npm run admin -- <command>` | Admin CLI from source. Omit `--` when running the built CLI. |
| `node dist/admin.js <command>` | Admin CLI from the production build. |

---

## 8. Admin and per-person deletion

The CLI reads `DB_PATH` from the environment (or `.env` in the current directory). List output shows masked contact identifiers only.

```bash
npm run admin -- list
npm run admin -- list --paused --json
npm run admin -- resume --user 7
npm run admin -- delete --user 7              # dry run: shows what would be deleted
npm run admin -- delete --user 7 --confirm    # permanent deletion

# Other selectors (useful when the person's ref is unknown)
npm run admin -- resume --phone 923001234567
npm run admin -- resume --bsuid PK.123456789
npm run admin -- delete --phone 923001234567 --confirm
```

Production: `node dist/admin.js list`, `node dist/admin.js resume --user 7`, `node dist/admin.js delete --user 7 --confirm`.

**Resume:** sets `mode='bot'`, clears the flow and handover state. Auto-replies resume on the next inbound message.

**Delete:** permanently removes the user row and, by cascade, their conversation, flow, appointments, processed inbound message IDs and outbound message-status rows. The dry run refuses to delete without `--confirm`. Other people's data is untouched. Database backups or platform snapshots taken earlier may still contain the person until they expire; keep backup retention short and documented.

For privacy requests, the stable reference is the `U<number>` in staff alerts or the masked row in `list`; operators can look up the person by phone/BSUID from their own records and run the deletion.

### Automatic chat deletion after 30 days

The server purges expired chat data at startup and every 6 hours. The period is `DATA_RETENTION_DAYS` (default 30).

| Data | When it is deleted |
| --- | --- |
| Inbound message IDs, outbound delivery statuses | When the record itself is older than the period, even if the customer is still active. |
| Conversation (language, WhatsApp profile name, unfinished booking flow, handover state) | After the customer has been inactive for the period. |
| Contact (phone/BSUID) | With the conversation, but only if the customer has no appointments. |
| Appointments, including past and cancelled ones | Never automatically. Use the per-person delete above. |

A chat still paused for staff is also deleted once expired, so if that customer writes again the bot answers them. Customers whose chat has expired but who have appointments still appear in `list`.

Deletion is permanent. Each run logs `retention_purge_completed` with counts only. The purge covers this database only, not backups, messages in WhatsApp itself, or data held by a hosted AI provider.

---

## 9. Tests

```bash
npm test
# Test Files  8 passed (8)
#      Tests  160 passed (160)
```

| Test file | What it proves |
| --- | --- |
| `webhook.test.ts` | Challenge echo, wrong token/mode rejection, valid signature + async processing, missing/wrong/malformed/tampered signatures rejected before any AI/send, invalid JSON, health. |
| `inbound-status.test.ts` | Duplicate message ID replied once; BSUID-only customer uses `recipient` and no `to`; same BSUID maps to one user; image gets a text-only prompt with no AI call; `131031` failed status logged critical with code/details, never replied/retried, not overwritten by late `sent`/`delivered`; out-of-order delivered/read progression; non-131031 failed status logged with details. |
| `retry.test.ts` | HTTP 500, documented temporary code `130429`, network error retried; `131031` never retried and logged critical; `131026` permanent not retried; retry limit and exponential delays; BSUID template payload. |
| `messaging-window.test.ts` | Free-form inside 24h; template outside (including exactly 24h); `131047` fallback to template; unrelated errors do not fall back; staff webhook payload has no PII; staff WhatsApp template outside staff window vs text inside; unconfigured staff channel logs clearly; webhook failure does not throw. |
| `booking.test.ts` | Step-by-step collection; summary and no save before YES; ambiguous "ok" does not confirm; decline; detail change forces new confirmation; taken slot yields only free slots; two patients never share a slot; DB unique guard; slot taken after being offered; reschedule updates one row and frees old slot; cancel frees slot; numbered selection for multiple appointments; one-shot booking. |
| `safety-language.test.ts` | Roman Urdu and Urdu replies + language persistence; FAQ grounded in config while ignoring AI-drafted reply; medical advice refused and handed over; pause blocks AI/replies; resume via staff; explicit human handover; out-of-scope handover; deterministic emergency before AI; AI-flagged emergency; AI failure handover; logs contain no phone/content; deletion removes one person's rows and leaves another's. |
| `retention.test.ts` | Chat data deleted at exactly 30 days; appointments and their contact never deleted; active and staff-paused chats kept while old message records go; old unowned status rows removed; startup run logs no identifiers; failures do not crash; `DATA_RETENTION_DAYS` validation. |
| `local-ai.test.ts` | `AI_PROVIDER=none` needs no `AI_API_KEY` (hosted providers still do); language detection, FAQ topics, emergencies, medical-advice/human/out-of-scope/uncertain handover; date/time parsing across English/Roman Urdu/Urdu; strict name and reason extraction; yes/no and negated-cancel handling; numbered/ordinal choices; unknown questions hand over instead of being stored. End-to-end with `LocalAiClient` and no external provider: step-by-step booking with explicit yes, Roman Urdu and Urdu bookings, grounded FAQs, double-booking prevention, reschedule, cancel/keep, handover + pause + resume, emergency. |
| `hybrid.test.ts` | On the built-in rules: all details in one message, a question asked instead of a name, a changed time, an unavailable slot, tapping through a booking, going back from every step, submenus, stale and repeated taps, human offer after two failed attempts. Also JSON schema sent to each provider, WhatsApp limits, and upgrade of an existing database. |

Tests use fake AI responses (or the real `LocalAiClient`) plus the real engine, an in-memory SQLite database, and a fake `fetch` for the WhatsApp Graph API and staff webhook. They make no external requests and need no secrets.

---

## 10. Outdated Meta assumptions from older docs/tutorials

Current official docs were checked on **31 December 2026**. Details and links are in [`docs/META_SETUP.md`](docs/META_SETUP.md).

| Older assumption | What current docs say | What this project does |
| --- | --- | --- |
| A WhatsApp user always has `wa_id`/`from`; send with `to`. | Webhooks also include business-scoped `user_id` / `from_user_id`. Phone fields can be omitted when the user has a username and no available phone. BSUID sends use `recipient`. | Supports both identifiers, merges them when available, sends with `to` when phone exists and `recipient` otherwise. |
| Status webhooks always include `contacts` and `recipient_id`. | Failed status webhooks omit `contacts`, and BSUID sends may omit `recipient_id`; correlate by `statuses[].id`. | Correlates by wamid only; never depends on recipient fields for statuses. |
| Statuses arrive in order. | Status webhooks can arrive late/out of order. | Keeps furthest-along status, never downgrades `failed`, handles unknown wamid. |
| Any API error can be retried. | `131031` is an integrity/account-restriction error (HTTP 403), not transient. Retrying wastes attempts and hides a policy problem. | `131031` is never retried, logged as CRITICAL, and must be investigated in WhatsApp Manager / Account Health. |
| Latest Graph API is v20/v21/v23. | At the time of writing the latest is **v27.0** (Nov 2026); **v25.0** remains available. | Pins configurable `v25.0` as requested. |
| A System User token never expires. | Docs describe System User tokens as long-lived, but generation asks for a token expiration preference and recommends 60 days for test systems. | Treat as long-lived but rotate before expiry; no automatic refresh. |
| You only assign the app to a System User. | Current docs distinguish **WhatsApp account** and **Messaging account** assets; assign both (Meta Business Suite does not cascade). Legacy WABA IDs and the `whatsapp_business_account` webhook object remain. | Uses the universal phone-number messages endpoint; setup docs cover both assets and WABA ID. |
| Development mode delivers real webhooks. | Development mode is for role users/dashboard-initiated tests; Meta says some webhooks are not delivered in Development mode. | Docs instruct switching to Live mode for real customer messages, while noting public App Review/listing is a separate question. |
| A successful send response means delivered. | The send response only means Meta accepted the message; delivery/read/failure come via status webhooks. | Stores statuses by wamid and logs final failures. |
| Free-form messages can be sent any time. | Free-form service messages are only allowed inside the 24-hour customer service window; outside it, approved templates are required. | Messaging layer enforces the window and falls back to an approved template. |
| "Publishing" always needs full App Review. | Going Live and being publicly listed are different. Live mode is needed for real webhooks; App Review/Business Verification/payment depend on access level and use case. | Docs explain both and tell you to follow the Dashboard checklist for production. |

---

## 11. Deployment

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for Railway, Render and a VPS (systemd + Caddy + persistent SQLite + backups), including env setup, health checks, admin access and scaling caveats.

Ten-second version: run **one instance**, attach a **persistent disk**, set `DB_PATH` to a file on that disk, expose HTTPS, use `/health` for checks, and set the Meta callback to `https://<host>/webhook`.

---

## 12. Phone acceptance test

Follow **[docs/MANUAL_TEST_SCRIPT.md](docs/MANUAL_TEST_SCRIPT.md)**. It covers greeting, grounded FAQs, full booking, confirming with `yes`, double-booking, reschedule, cancel, Roman Urdu, Urdu, image/voice, handover + pause + resume, medical advice, emergency, delivery statuses, template behaviour, cleanup, and pass criteria.

---

## 13. Known limitations and production notes

- Single clinic, single capacity per slot. There are no per-doctor rosters, buffers, holidays, or multi-location calendars. Booking a time blocks it clinic-wide.
- SQLite plus an in-process processing queue means **one application instance**. Multiple replicas would need a shared database and queue; do not scale horizontally on this design.
- Only inbound `text` messages are processed; all other types get the "please send text" reply. Button/list replies are not interpreted.
- In hosted AI modes (`openai` / `anthropic` / `gemini`), the provider receives the customer's message text and clinic facts for classification. The app does not log that text, but the provider's data-handling terms apply. In no-AI mode (`AI_PROVIDER=none`) message text never leaves the server.
- Classification quality depends on the configured mode: the hosted model handles broader natural language; the local rules cover common English/Roman Urdu/Urdu phrasings and ask again, then offer a human, when unsure. Misclassifications are handled safely at confirmation (fresh summary / no save), but review logs and try the manual script before go-live.
- `reply` text from a hosted model is intentionally ignored. Answers come from fixed templates and `clinic.config.json`.
- No admin web UI, no payment processing, and no template-management API. Use the CLI and WhatsApp Manager.
- No credentials or `.env` are shipped; generate your own System User token, app secret and verify token.
