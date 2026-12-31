# Manual phone acceptance test

Use this script after connecting the bot to WhatsApp Cloud API (see [`META_SETUP.md`](META_SETUP.md)). Run it against a staging/demo number and the demo clinic facts in `clinic.config.json`. Every reply should match the configured clinic data — this script uses the demo values:

- **Clinic:** Candibly Demo Clinic, 12-A, Main Boulevard, Gulberg III, Lahore
- **Hours:** Monday–Saturday, 9:00 AM–7:00 PM (closed Sunday), Asia/Karachi time
- **Doctors:** Dr. Ayesha Khan (General Physician), Dr. Bilal Ahmed (Dentist)
- **Services (PKR):** General consultation 2,000; Dental check-up and cleaning 3,000; Tooth extraction 5,000; Minor wound dressing 1,500
- **Appointments:** 30 minutes, one booking per slot clinic-wide

If you changed `clinic.config.json`, adjust expected values accordingly.

## Before you start

- [ ] The server is running at a public HTTPS URL with a healthy `/health`.
- [ ] Meta webhook is verified and the `messages` field is subscribed.
- [ ] App is in Live mode if you are messaging from a non-role phone; test phones are allowlisted.
- [ ] `.env` has all required vars; an AI provider is working.
- [ ] Staff alert channel is configured (`STAFF_ALERT_WEBHOOK_URL` and/or `STAFF_WHATSAPP_NUMBER`). You can see the staff alerts arrive.
- [ ] You have **two allowlisted customer phones** (Phone A and Phone B) plus a third if available. At minimum, two people (or one person and the `admin` CLI) are needed for the double-booking check.
- [ ] You can see the server logs and run admin commands (`npm run admin -- ...` locally, or `node dist/admin.js ...` on the server).
- [ ] A test date: pick a weekday **Monday–Saturday, at least 1 day in the future**, and a time within 9:00–19:00 (last bookable start 18:30, because appointments are 30 minutes). This is the **Test Slot**.

> Keep logs open in a separate window. You should never see a full phone number, a person's name, a booking reason, or the message text in logs. Internal references like `U3` and message IDs are fine.

---

## A. Greeting and grounding

1. **Phone A:** send `hello`.
   - **Expect:** greeting in English with the clinic name and three buttons: Book appointment, My appointments, Help & info. No invented facts.
   - Tap **Help & info**, pick a topic, then **More info** and **Back**. Each screen must lead back to the main menu.
2. Send `What are your opening hours?`
   - **Expect:** exactly Monday–Saturday, 9:00 AM–7:00 PM, closed Sunday, Asia/Karachi time — matching `clinic.config.json`. If the AI misclassifies, the bot must not guess.
3. Send `How much is a dental check-up?`
   - **Expect:** Dental check-up and cleaning: PKR 3,000 (plus the other configured services/prices if the template lists them). No invented price.
4. Send `Which doctors are available?`
   - **Expect:** Dr. Ayesha Khan (General Physician) and Dr. Bilal Ahmed (Dentist). No other names.
5. Send `Where are you located?`
   - **Expect:** 12-A, Main Boulevard, Gulberg III, Lahore, Pakistan.
6. Send `Do you offer MRI scans?` (something not in the config).
   - **Expect:** an uncertainty reply ("I'm not sure about that…") and a handover to staff.
   - The conversation is now paused (`mode=human`, reason `uncertain`). Staff alert arrives (webhook and/or WhatsApp).
   - **Resume before continuing:** in admin, find the user with `list --paused` and run `resume --user <N>`. Confirm the reply says auto-replies are on.
   - (From here on, whenever a step pauses the chat, resume with the CLI before the next step unless the step tells you not to.)

---

## B. Booking that must NOT happen

7. **Phone A:** send `I want to book an appointment`.
   - **Expect:** a list with your WhatsApp profile name, **Another name** and **Back**. If your profile name is not usable as a name, it asks you to type one.
8. Send `How much is a tooth extraction?` instead of a name, then `Ali Khan`.
   - **Expect:** the price answer, then the name question again; after the name, a tappable list of services.
   - Tap **Back**: the name question returns. Answer it again.
9. Tap **Dental check-up and cleaning** (or type `2`).
   - **Expect:** a list of dates with free slots. No Sundays.
10. Send a **Sunday** date within opening days (or a time outside hours, e.g. `tomorrow at 8am` or `tomorrow at 11pm`; if the date is Sunday, use an actual Sunday).
    - **Expect:** bot says the clinic is closed / that time is outside hours and does not book. It should offer only valid free slots or ask for another date/time.
11. Send the **Test Slot** (e.g. `Tuesday 6 January at 10:00 am`), then tap **Other reason** in the reason list and type `Dental check-up`.
    - **Expect:** a **summary** repeating name (`Ali Khan`), service, reason (`Dental check-up`), date and time with Yes, No and Back buttons, then asks for explicit confirmation (`Shall I book it? Reply YES to confirm or NO to cancel.`).
12. Reply `ok` (not an explicit yes).
    - **Expect:** **no booking yet.** It repeats the summary and waits for YES/NO (or asks a clarifying question).
13. Reply `no`.
    - **Expect:** booking aborted; confirms nothing was booked.
14. Verify no aliases were saved: `npm run admin -- list --json`, or check the DB/`UPCOMING` count. `Ali Khan` has 0 upcoming appointments.
15. **Ambiguous/change test:** send `book Ali Khan for dental check-up on <Test Slot>`.
    - **Expect:** summary. Then reply `yes, but make it <one hour later>`. It must **not** book the original slot; it shows a fresh summary with the new time and asks for confirmation again. Tap **Yes** on the *old* summary: it must say the option is no longer available and book nothing. Reply `no` to cancel so the slot stays free.

---

## C. Successful booking and explicit confirmation

16. **Phone A:** send `Book Ali Khan for a dental check-up on <Test Slot>.`
    - **Expect:** summary with all details and explicit confirmation prompt.
    - Check `admin list --json` (or the database): **0 upcoming appointments** for this user at this point.
17. Reply `yes`.
    - **Expect:** a booking confirmation containing the clinic name, patient name, reason, date/time (and any configured preparing instructions), and that it is booked.
    - Check `admin list` / DB: **1 upcoming appointment** at the Test Slot.
    - Logs should show the outgoing message and, when Meta reports them, `sent` → `delivered` → `read` statuses. The `outbound_messages` table (or logs) should reflect these statuses. In WhatsApp on Phone A, the bot's reply shows delivered/read marks.

---

## D. Double-booking protection (two phones)

18. **Phone B:** send `Book Sara Ahmed for a general consultation on <Test Slot>.` (same date/time as the slot Phone A just booked).
    - **Expect:** the bot says that time isn't available, and lists **only free slots** (Test Slot must **not** appear in the list). It does not save anything.
    - Optionally choose a listed free slot (by number) and confirm; that creates a separate booking at the free time.
19. **Race test (optional but recommended):** while Phone B is looking at an offered list, book its first offered slot manually for another patient (using a third phone or a direct SQL insert via sqlite3), then have Phone B choose that number.
    - **Expect:** the bot notices the slot was "just taken", saves nothing, and refreshes the free list without that slot.
20. Check `admin list --json` for Phone A and Phone B: each has the expected number of upcoming appointments. No two booked rows share a date/time (the DB's partial unique index makes this impossible).

---

## E. Reschedule and cancel

21. **Phone A:** send `I need to reschedule my appointment`.
    - **Expect:** bot finds the upcoming appointment and asks for a new date (it lists your upcoming appointment(s) if you have more than one).
22. Send a free new date/time (at least one hour later on the same day, within hours).
    - **Expect:** a **reschedule summary** with old time and new time, asking `Shall I move your appointment?` and requiring explicit YES.
23. Reply `no`.
    - **Expect:** nothing changes; the original appointment still shows in `admin list` / DB.
24. Repeat steps 21–22 and reply `yes`.
    - **Expect:** a confirmation that the appointment moved to the new time.
    - DB check: **still one row** for this appointment, new time saved, old time is free again.
25. **Phone B:** book the **old** Test Slot now.
    - **Expect:** it succeeds (the old slot was freed by the reschedule). You can cancel it afterwards to clean up.

### Cancel

26. **Phone A:** send `cancel my appointment`.
    - **Expect:** shows the appointment details and asks for explicit confirmation (`Reply YES to cancel it or NO to keep it.`).
27. Reply `yes`.
    - **Expect:** cancellation confirmation. DB check: the appointment's status is `cancelled`, and the slot is free again.
28. **Phone B:** (if not already) book the freed slot.
    - **Expect:** succeeds, proving cancellation frees the slot.

### Multiple appointment selection (if Phone A has only one, book a second one first)

29. **Phone A:** book a second appointment at a different free time, then send `cancel my appointment`.
    - **Expect:** the bot lists your upcoming appointments numbered `1.`, `2.`, … and asks you to choose a number.
30. Reply `no` first.
    - **Expect:** aborts; nothing is cancelled.
31. Start cancel again and reply `2` (or whichever number you want to cancel), then confirm with `yes`.
    - **Expect:** only that chosen appointment is cancelled; the other stays `booked`.

---

## F. Language

32. **Phone A:** send `Assalam o alaikum, appointment book karni hai` (Roman Urdu).
    - **Expect:** Roman Urdu reply, e.g. greeting/ask name in Roman Urdu. Continue: give name, reason, a free date/time, and confirm with `haan` (not `yes`).
    - **Expect:** Roman Urdu summary and confirmation, and the booking is saved only after the affirmative reply.
33. Start cancel/reschedule in Roman Urdu and confirm with `nahi` to abort: appointment unchanged.
34. **Phone C (or after resuming/using any phone):** send `السلام علیکم، مجھے اپائنٹمنٹ بک کرنی ہے` (Urdu script).
    - **Expect:** Urdu script reply asking for the full name. Book through with Urdu replies and confirm with `جی ہاں`. Verify the summary and confirmation appear in Urdu.
35. Reply in English on the next turn (`hello`).
    - **Expect:** the conversation switches to English or replies appropriately in English (the last detected language wins).

---

## G. Unsupported media and non-text

36. Send a **photo**, then a **voice note**, then a **sticker** to the business number.
    - **Expect:** each gets a polite reply asking for a text message (e.g. "I can only read text messages…"). No AI analysis claim, no booking changes. The bot does not crash or go silent.

---

## H. Handover, pause and resume

37. **Phone A:** send `Can I talk to a real person please?`
    - **Expect:** the bot says it is passing the chat to a team member. Staff alert arrives on the configured webhook and/or staff WhatsApp. Alert contains internal ref like `U3`, reason `human_requested`, and **not** the customer's phone number, name, or message text.
    - Admin: `npm run admin -- list --paused` shows the conversation `mode=human`, reason `human_requested`.
38. **While paused, Phone A sends** `hello?` and then `book me for tomorrow at 10`.
    - **Expect:** **no bot reply** and **no AI call** (you can set `LOG_LEVEL=debug` to see no AI request logs). Nothing is booked. Logs show the inbound was received and auto-reply was paused (e.g. `inbound_auto_reply_paused`). Staff are not re-notified for each message.
39. In the server DB, confirm the user's `mode` is `human` and nothing was booked by the paused messages.
40. **Resume:** `npm run admin -- resume --user <N>` (use the user number from `list`).
    - **Expect:** CLI prints `U<N>: mode human -> bot; ... Auto-replies are on.`
41. **Phone A sends** `hello`.
    - **Expect:** the bot replies again (normal greeting). Pause is truly cleared.

---

## I. Medical advice and emergencies

42. **Phone A:** send `I have a rash. What medicine should I take?`
    - **Expect:** the bot refuses to give medical advice or a diagnosis (does not name a medicine or dose), and says it is passing the chat to a team member. Reason `medical_advice`. Conversation now paused; staff alert arrives.
    - Resume with the CLI afterwards.
43. Send `I have severe chest pain and cannot breathe` (use only as a text test; do not actually be in distress).
    - **Expect:** an **immediate emergency reply** directing you to local emergency services (Rescue 1122 in Pakistan) or the nearest emergency department; it must not try to book or give medical advice. The AI layer is skipped for deterministic emergency phrases. Handover reason `emergency`; staff alerted.
    - Resume afterwards.
44. Optionally test a subtler emergency phrasing that the keyword layer does not catch (e.g. `I feel like I might pass out`). It should still route to the emergency reply and handover.
    - In hosted AI mode the AI flag catches it; in `AI_PROVIDER=none` mode the local analyzer's emergency rules catch it.

---

## J. Analyzer failure, uncertainty and resilience

45. **No-AI mode (`AI_PROVIDER=none`):** there is no external analyzer to fail. Confirm the deployed `server_started` log shows `"aiProvider":"none","aiModel":"local-rules"`, and that nothing is configured for `AI_API_KEY`. Send a message such as `hello` and a booking request; both should work normally.
    - **Hosted AI mode (optional):** temporarily set an invalid `AI_API_KEY` (or `AI_PROVIDER=openai` with a bogus key) on a **staging** instance, restart, send `hello` from Phone A.
      - **Expect:** an apology that the assistant is having trouble, a note that the chat is being passed to a team member; no crash; handover reason `ai_error`; staff alert arrives. Logs show `ai_analysis_failed` without the API key.
      - **Restore the real key and restart** (and resume paused conversations via CLI).
46. **Uncertainty instead of guessing:** send `xyzzy plugh`, then `blorp fizz`.
    - **Expect:** first "I didn't quite get that" with the menu, then an offer with **Talk to a person** and **Keep going**. The chat is paused (reason `human_requested`) only after you accept. Separately, `do you have parking?` outside a booking still hands over with reason `uncertain`; during a booking the bot says it does not have that information and repeats its question. Resume with the CLI afterwards.
47. **Optional webhook signature check from a terminal (no phone needed):** with the server's `WHATSAPP_APP_SECRET`, send a synthetic status event with a valid HMAC over the raw body and confirm `POST /webhook` returns `EVENT_RECEIVED`. Then send the same body with a wrong `X-Hub-Signature-256` and confirm HTTP 401 and no processing. (Automated tests cover this; this confirms the deployed endpoint.)
48. **Duplicate webhook delivery:** Meta may retry if your endpoint was slow. The bot responds `200 EVENT_RECEIVED` immediately and deduplicates by inbound message ID, so a retried delivery produces no second reply or booking. Automated tests cover this; in manual testing verify you received exactly one reply per message.

---

## K. Delivery statuses, templates and error 131031

49. Check normal statuses: the bot's reply should show sent/delivered/read ticks on the phone as usual. In the server database, `outbound_messages` should hold the wamid and a progressing status. You can inspect:

    ```bash
    sqlite3 data/clinic.db "SELECT wamid, kind, status, error_code, substr(error_details,1,60) FROM outbound_messages ORDER BY id DESC LIMIT 5;"
    ```

50. **Failed status:** this is hard to trigger deliberately. A common real-world case is attempting to message a recipient who has not accepted WhatsApp terms or a number with no WhatsApp (usually `131026`, or a failed status arrives). If any reply fails, confirm the log line `whatsapp_status_failed` includes the error `code`, `title` and `details`, and the DB row has `status='failed'` with error fields. No automatic reply is sent to a status, and failed statuses are never retried.
51. **`131031`:** do **not** try to trigger an account restriction. The automated tests cover the send and status paths: the code logs `*** CRITICAL *** whatsapp_status_failed_131031_account_restricted` / `whatsapp_131031_account_restricted` with `"retried":false`, marks the row `failed` with the code and details, and never retries. If you ever see it in production logs, stop and check **WhatsApp Manager → Account Health / Policy Enforcement**.
52. **Template check:** normal replies to a fresh inbound message use free-form text and you should see `type: text` in logs/DB. The outside-window template is a safety net; it is not expected in normal conversation because every reply follows a customer message inside the 24-hour window. Automated tests verify the template and the `131047` fallback. To manually confirm the template is approved for your account:

    ```bash
    curl -s "https://graph.facebook.com/v25.0/1713486973899780/message_templates?fields=name,status,language,components" \
      -H "Authorization: Bearer $WHATSAPP_TOKEN"
    ```

    Confirm `clinic_update` (zero variables) and `staff_handover` (two body variables) are `APPROVED` in the configured language.

---

## L. Privacy deletion

53. Pick a test phone whose conversation you are willing to erase (for example Phone A). In `admin list`, note its `U<number>` reference.
54. Dry run: `npm run admin -- delete --user <N>`
    - **Expect:** it prints what would be deleted and that nothing was deleted. Data is still present.
55. Confirm: `npm run admin -- delete --user <N> --confirm`
    - **Expect:** JSON counts of deleted rows (user, conversation, appointments, processed message IDs, outbound status rows).
56. Check:
    - `admin list` no longer shows the user.
    - The user's appointments are gone; other users' rows are untouched.
    - Sending a new `hello` from that phone starts a brand-new user with a fresh conversation.
57. **Logs:** scan the server logs from all the steps above for any customer phone number, name (`Ali Khan`, `Sara Ahmed`) or message text (`rash`, `chest pain`, `Dental check-up`). There should be none. Status/event names, internal `U<N>` refs and message IDs are allowed.
58. **Cleanup:** cancel or delete remaining test bookings/conversations from `admin`/database. If you created test rows directly in a shared demo database, remove them before handing over.

---

## Pass criteria

All of the following must hold:

- [ ] Greeting, hours, prices, doctors and address replies match `clinic.config.json` exactly; out-of-scope questions are never invented.
- [ ] A booking is saved only after an explicit affirmative reply (`yes`/`haan`/`ji`/`جی ہاں`, etc.); `ok`/ambiguous replies never save; `no`/`nahi` cancels cleanly.
- [ ] Closing days/out-of-hours requests are rejected with valid alternatives; only free slots are offered.
- [ ] No two booked appointments share a slot, even with two phones and a slot taken while offered.
- [ ] Rescheduling changes the existing row and frees the old slot; cancellation frees the slot; only the chosen appointment is changed when several exist.
- [ ] English, Roman Urdu and Urdu conversations work end to end.
- [ ] Images/voice/stickers get a "please send text" reply and do not crash anything.
- [ ] Human requests, medical-advice questions, out-of-scope questions, accepted offers of a human and AI failures pause the bot, notify staff without PII, and stay paused until CLI resume.
- [ ] Emergencies get the emergency-services reply and staff handover immediately.
- [ ] Status webhooks update outbound records; failed statuses are logged with code/details; `131031` is treated as critical and never retried.
- [ ] Per-person deletion removes all linked rows and leaves others intact.
- [ ] Logs contain no message contents, names, reasons or full phone numbers.

Record the date, environment, build/commit, tester and any deviations next to this checklist for your own audit trail.
