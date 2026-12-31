import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAiClient } from '../src/ai';
import { loadConfig, loadClinicConfig } from '../src/config';
import { createAppointment, findOrCreateUser, listUpcomingAppointments, resumeBot } from '../src/db';
import { analyzeLocally, LocalAiClient } from '../src/local-ai';
import { Harness, TEST_NOW, TUESDAY_10AM } from './helpers';

const clinic = loadClinicConfig(`${process.cwd()}/clinic.config.json`);

function analyze(
  text: string,
  options: {
    flow?: any;
    hint?: 'en' | 'ur' | 'roman_ur';
    offeredSlots?: any[];
    offeredAppointments?: any[];
  } = {},
) {
  return analyzeLocally({
    text,
    languageHint: options.hint ?? 'en',
    nowMs: TEST_NOW, // Mon 5 Jan 2026, 09:00 Asia/Karachi
    clinic,
    flow: options.flow ?? null,
    offeredSlots: options.offeredSlots ?? [],
    offeredAppointments: options.offeredAppointments ?? [],
  });
}

const collectName = { action: 'book', step: 'collect' } as const;
const collectReason = { action: 'book', step: 'collect', name: 'Ali Khan' } as const;
const collectDateTime = { action: 'book', step: 'collect', name: 'Ali Khan', reason: 'Fever' } as const;
const bookConfirm = {
  action: 'book',
  step: 'confirm',
  name: 'Ali Khan',
  reason: 'Fever',
  date: '2026-01-06',
  time: '15:00',
} as const;
const cancelConfirm = {
  action: 'cancel',
  step: 'confirm',
  name: 'Ali Khan',
  reason: 'Fever',
  targetAppointmentId: 1,
} as const;

describe('local AI: language and safety classification', () => {
  it('detects English, Roman Urdu and Urdu script', () => {
    expect(analyze('Where are you located?').language).toBe('en');
    expect(analyze('aap kahan hain?').language).toBe('roman_ur');
    expect(analyze('آپ کا پتہ کیا ہے؟').language).toBe('ur');
    expect(analyze('hello', { hint: 'roman_ur' }).language).toBe('roman_ur');
  });

  it.each([
    ['What are your timings?', 'hours'],
    ['What is your schedule?', 'hours'],
    ['Are you open on Sunday?', 'hours'],
    ['Where are you located?', 'address'],
    ['Which doctors do you have?', 'doctors'],
    ['What services do you offer?', 'services'],
    ['How much is a dental check-up?', 'prices'],
    ['How long is an appointment?', 'appointment_length'],
  ] as const)('maps FAQ %j to %s', (text, topic) => {
    const result = analyze(text);
    expect(result.intent).toBe('faq');
    expect(result.faq_topic).toBe(topic);
  });

  it('answers the same FAQs from Roman Urdu and Urdu', () => {
    expect(analyze('aap ke timings kya hain?')).toMatchObject({ intent: 'faq', faq_topic: 'hours', language: 'roman_ur' });
    expect(analyze('aap kahan hain?')).toMatchObject({ intent: 'faq', faq_topic: 'address' });
    expect(analyze('fees kitni hai?')).toMatchObject({ intent: 'faq', faq_topic: 'prices' });
    expect(analyze('آپ کے اوقات کیا ہیں؟')).toMatchObject({ intent: 'faq', faq_topic: 'hours', language: 'ur' });
    expect(analyze('کتنے ڈاکٹر ہیں؟')).toMatchObject({ intent: 'faq', faq_topic: 'doctors' });
  });

  it('flags emergencies, medical-advice requests, human requests and out-of-scope asks for handover', () => {
    for (const text of [
      'I think I might pass out',
      'saans nahi aa rahi hai',
      'مجھے سانس نہیں آ رہی',
      'I want to kill myself',
    ]) {
      expect(analyze(text).emergency).toBe(true);
    }
    for (const text of [
      'What medicine should I take for fever?',
      'mujhe bukhar hai kya dawai loon?',
      'دوا کیا لوں؟',
    ]) {
      expect(analyze(text)).toMatchObject({ needs_handover: true, handover_reason: 'medical_advice' });
    }
    expect(analyze('I want to talk to a human')).toMatchObject({
      intent: 'handover',
      needs_handover: true,
      handover_reason: 'human_requested',
    });
    expect(analyze('mujhe insaan se baat karni hai')).toMatchObject({
      intent: 'handover',
      handover_reason: 'human_requested',
    });
    expect(analyze('Can I get a refund?')).toMatchObject({ needs_handover: true, handover_reason: 'out_of_scope' });
  });

  it('treats a question about an existing appointment as one it cannot answer', () => {
    for (const text of ['When is my appointment?', 'What time is my appointment?', 'I have an appointment, when is it?']) {
      expect(analyze(text)).toMatchObject({ intent: 'faq', faq_topic: 'other' });
    }
  });

  it('detects booking, reschedule and cancel intents in all three languages', () => {
    expect(analyze('Book an appointment').intent).toBe('book');
    expect(analyze('appointment chahiye kal 10 baje')).toMatchObject({ intent: 'book', language: 'roman_ur' });
    expect(analyze('اپائنٹمنٹ چاہیے')).toMatchObject({ intent: 'book', language: 'ur' });
    expect(analyze('میں ڈاکٹر سے ملنا چاہتا ہوں')).toMatchObject({ intent: 'book', reason: null });
    expect(analyze('I need a doctor')).toMatchObject({ intent: 'book', reason: null });
    expect(analyze('Reschedule my appointment to Friday 11am')).toMatchObject({
      intent: 'reschedule',
      date: '2026-01-09',
      time: '11:00',
    });
    expect(analyze('kal 4 baje reschedule kar do')).toMatchObject({
      intent: 'reschedule',
      date: '2026-01-06',
      time: '16:00',
    });
    expect(analyze('cancel my appointment').intent).toBe('cancel');
    expect(analyze('I want to cancel').intent).toBe('cancel');
  });
});

describe('local AI: date and time parsing', () => {
  it.each([
    ['tomorrow 3pm', '2026-01-06', '15:00'],
    ['tomorrow at 10:30 am', '2026-01-06', '10:30'],
    ['today 5pm', '2026-01-05', '17:00'],
    ['next monday at 10', '2026-01-12', '10:00'],
    ['Friday 11am', '2026-01-09', '11:00'],
    ['6 january 3pm', '2026-01-06', '15:00'],
    ['2026-01-07 15:30', '2026-01-07', '15:30'],
    ['07/01 at 4pm', '2026-01-07', '16:00'],
    ['07.01 4pm', '2026-01-07', '16:00'],
    ['kal 10 baje', '2026-01-06', '10:00'],
    ['kal shaam 4 baje', '2026-01-06', '16:00'],
    ['subah 10 baje', null, '10:00'],
    ['parson 3 baje', '2026-01-07', '15:00'],
    ['کل صبح 10 بجے', '2026-01-06', '10:00'],
    ['کل 4 بجے', '2026-01-06', '16:00'],
  ] as const)('parses %j', (text, date, time) => {
    expect(analyze(text)).toMatchObject({ date, time });
  });

  it.each([
    ['3:30', '15:30'],
    ['at 12', '12:00'],
    ['12 baje', '12:00'],
    ['5 baje shaam', '17:00'],
    ['3 baje', '15:00'],
  ] as const)('parses standalone time %j', (text, time) => {
    expect(analyze(text)).toMatchObject({ time });
  });
});

describe('local AI: names, reasons and flow choices', () => {
  it('extracts names only when they are clearly names', () => {
    expect(analyze('book for Ali tomorrow 3pm')).toMatchObject({ intent: 'book', name: 'Ali', date: '2026-01-06' });
    expect(analyze('book an appointment for my son Ali')).toMatchObject({ intent: 'book', name: 'Ali' });
    expect(analyze('book for my wife')).toMatchObject({ intent: 'book', name: null, reason: null });
    expect(analyze('I want to book an appointment').name).toBeNull();
    expect(analyze('my name is Ali Khan, kal 10 baje appointment chahiye')).toMatchObject({
      intent: 'book',
      name: 'Ali Khan',
      date: '2026-01-06',
      time: '10:00',
    });
    expect(analyze('میرا نام علی ہے، کل صبح 10 بجے اپائنٹمنٹ چاہیے')).toMatchObject({
      intent: 'book',
      name: 'علی',
      date: '2026-01-06',
      time: '10:00',
    });

    expect(analyze('Ali Khan', { flow: collectName })).toMatchObject({ name: 'Ali Khan' });
    expect(analyze('ali', { flow: collectName })).toMatchObject({ name: 'Ali' });
    expect(analyze('Ali, kal 10 baje', { flow: collectName })).toMatchObject({
      name: 'Ali',
      date: '2026-01-06',
      time: '10:00',
    });
    for (const text of ['Actually I need an appointment', 'I need an appointment', 'fever', '2', 'ok']) {
      expect(analyze(text, { flow: collectName }).name).toBeNull();
    }
  });

  it('reads reasons, including short reasons in the same message as a booking', () => {
    expect(analyze('book for fever')).toMatchObject({ intent: 'book', reason: 'fever' });
    expect(analyze('I need appointment for tooth pain')).toMatchObject({ intent: 'book', reason: 'tooth pain' });
    expect(analyze('mujhe bukhar hai appointment chahiye')).toMatchObject({ intent: 'book', reason: 'bukhar' });
    expect(analyze('mujhe appointment chahiye kal subah 10 baje bukhar ke liye')).toMatchObject({
      intent: 'book',
      reason: 'bukhar',
      date: '2026-01-06',
      time: '10:00',
    });
    expect(analyze('fever', { flow: collectReason })).toMatchObject({ reason: 'fever' });
    expect(analyze('bukhar hai', { flow: collectReason })).toMatchObject({ reason: 'bukhar' });
    expect(analyze('dental checkup kal 10 baje', { flow: collectReason })).toMatchObject({
      reason: 'dental checkup',
      date: '2026-01-06',
      time: '10:00',
    });
    expect(analyze('reason is tooth pain', { flow: collectReason }).reason).toBe('tooth pain');
    expect(analyze('my name is Ali', { flow: collectReason })).toMatchObject({ name: 'Ali', reason: null });
  });

  it('handles confirmation and denial differently for book vs cancel flows', () => {
    for (const text of ['yes', 'haan', 'ji', 'theek hai', 'book it', 'haan ji', 'confirm']) {
      expect(analyze(text, { flow: bookConfirm })).toMatchObject({ intent: 'confirm' });
    }
    for (const text of ['no', 'nahi', 'cancel', 'cancel this request', "don't cancel", 'nahi chahiye', 'mat karo']) {
      expect(analyze(text, { flow: bookConfirm })).toMatchObject({ intent: 'deny' });
    }
    // Ambiguous acknowledgements are not treated as yes.
    for (const text of ['ok', 'sure']) {
      expect(analyze(text, { flow: bookConfirm }).intent).not.toBe('confirm');
    }

    for (const text of ['yes', 'cancel', 'cancel it', 'cancel my appointment', 'haan cancel kar do']) {
      expect(analyze(text, { flow: cancelConfirm })).toMatchObject({ intent: 'confirm' });
    }
    for (const text of ['no', 'nahi', "don't cancel", 'dont cancel', 'keep it', 'cancel nahi karna', 'cancel mat karo']) {
      expect(analyze(text, { flow: cancelConfirm })).toMatchObject({ intent: 'deny' });
    }
  });

  it('understands a changed time inside a yes/no reply', () => {
    expect(analyze('yes, make it 4pm', { flow: bookConfirm })).toMatchObject({ intent: 'confirm', time: '16:00' });
    expect(analyze('no, make it 4pm', { flow: bookConfirm })).toMatchObject({ intent: 'deny', time: '16:00' });
    expect(analyze('4pm', { flow: bookConfirm })).toMatchObject({ intent: 'provide_info', time: '16:00' });
  });

  it('maps numbered and ordinal choices to offered slots or appointments', () => {
    const offeredSlots = [1, 2, 3].map((index) => ({ index, iso: `slot-${index}`, label: `Slot ${index}` }));
    const offeredAppointments = [1, 2].map((index) => ({ index, id: index, label: `Appt ${index}` }));
    const slotFlow = { ...collectDateTime, offeredSlots: ['slot-1', 'slot-2', 'slot-3'] };

    expect(analyze('1', { flow: slotFlow, offeredSlots })).toMatchObject({ selected_slot: 1 });
    expect(analyze('the second one', { flow: slotFlow, offeredSlots })).toMatchObject({ selected_slot: 2 });
    expect(analyze('option 3', { flow: slotFlow, offeredSlots })).toMatchObject({ selected_slot: 3 });
    expect(analyze('do wala', { flow: slotFlow, offeredSlots })).toMatchObject({ selected_slot: 2 });
    expect(analyze('4', { flow: slotFlow, offeredSlots }).selected_slot).toBeNull();

    const chooseFlow = { action: 'cancel', step: 'collect', offeredAppointments: [1, 2] };
    expect(analyze('2', { flow: chooseFlow, offeredAppointments })).toMatchObject({ appointment_choice: 2 });
    expect(analyze('second', { flow: chooseFlow, offeredAppointments })).toMatchObject({ appointment_choice: 2 });
  });

  it('never stores an unknown question as a name or reason', () => {
    for (const flow of [collectName, collectReason, collectDateTime]) {
      expect(analyze('do you have parking?', { flow })).toMatchObject({
        intent: 'faq',
        faq_topic: 'other',
        name: null,
        reason: null,
      });
    }
    expect(analyze('do you have parking?')).toMatchObject({ intent: 'faq', faq_topic: 'other' });
  });
});

describe('AI_PROVIDER=none configuration', () => {
  const baseEnv = (): NodeJS.ProcessEnv => ({
    WHATSAPP_TOKEN: 'token',
    WHATSAPP_PHONE_NUMBER_ID: '1464380190100221',
    WHATSAPP_APP_SECRET: 'app-secret',
    WHATSAPP_VERIFY_TOKEN: 'verify-token',
  });

  it('does not require AI_API_KEY when AI_PROVIDER=none', () => {
    const config = loadConfig({ ...baseEnv(), AI_PROVIDER: 'none' });
    expect(config.ai).toEqual({ provider: 'none', apiKey: '', model: 'local-rules', baseUrl: '' });
    expect(createAiClient(config.ai)).toBeInstanceOf(LocalAiClient);
  });

  it('accepts AI_ENABLED=false as a shorthand for no AI', () => {
    const config = loadConfig({ ...baseEnv(), AI_ENABLED: 'false' });
    expect(config.ai.provider).toBe('none');
    expect(createAiClient(config.ai)).toBeInstanceOf(LocalAiClient);
  });

  it('still requires AI_API_KEY for hosted providers and rejects unknown providers', () => {
    expect(() => loadConfig({ ...baseEnv(), AI_PROVIDER: 'openai' })).toThrow(/AI_API_KEY/);
    expect(() => loadConfig(baseEnv())).toThrow(/AI_API_KEY/);
    expect(() => loadConfig({ ...baseEnv(), AI_PROVIDER: 'bogus' })).toThrow(/AI_PROVIDER/);
  });
});

describe('local AI: end-to-end conversations without any external AI provider', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness({ engineAi: new LocalAiClient() });
  });

  afterEach(() => {
    h.close();
  });

  const say = async (text: string, options?: { from?: string }) => {
    await h.text(text, undefined, options);
    return h.lastText();
  };

  it('books an appointment step by step, requires explicit yes, and saves only after confirmation', async () => {
    expect(await say('I want to book an appointment')).toContain('What is your full name?');
    expect(await say('Ali Khan')).toContain('Which service would you like?');
    expect(await say('Dental check-up')).toContain('What date would you prefer?');
    expect(await say('tomorrow')).toContain('These times are free on Tue 6 Jan 2026');
    expect(await say('10am')).toContain('reason for your visit');

    const summary = await say('Dental check-up');
    expect(summary).toContain('Service: Dental check-up and cleaning');
    expect(summary).toContain('Name: Ali Khan');
    expect(summary).toContain('Reason: Dental check-up');
    expect(summary).toContain('Tue 6 Jan 2026');
    expect(summary).toContain('10:00');
    expect(summary).toContain('Shall I book it?');
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);
    expect(h.conversationFor().flow?.step).toBe('confirm');

    // "ok" is not an explicit yes: summary repeated, still nothing saved.
    expect(await say('ok')).toContain('Shall I book it?');
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);

    expect(await say('yes')).toContain("You're booked!");
    const rows = h.db.prepare('SELECT * FROM appointments').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      patient_name: 'Ali Khan',
      reason: 'Dental check-up',
      starts_at: TUESDAY_10AM,
      status: 'booked',
    });
    expect(h.conversationFor().flow).toBeNull();
    expect(h.fakeFetch.calls.some((call) => call.url.includes('ai.example.test'))).toBe(false);
  });

  it('books from a single Roman Urdu sentence and confirms in Roman Urdu', async () => {
    const first = await say('mujhe appointment chahiye kal subah 10 baje bukhar ke liye');
    expect(first).toContain('Aap ka poora naam kya hai?');
    expect(await say('Ali Khan')).toContain('Aap kaunsi service chahte hain?');
    expect(await say('1')).toContain('Kya main yeh appointment book kar doon?');
    expect(h.lastText()).toContain('Wajah: bukhar');
    expect(await say('haan')).toContain('Aap ki appointment book ho gayi hai.');
    const row = h.db.prepare('SELECT * FROM appointments').get() as any;
    expect(row).toMatchObject({ patient_name: 'Ali Khan', reason: 'bukhar', starts_at: TUESDAY_10AM });
    expect(h.conversationFor().language).toBe('roman_ur');
  });

  it('books in Urdu script', async () => {
    expect(await say('کل صبح 10 بجے اپائنٹمنٹ چاہیے')).toContain('آپ کا پورا نام کیا ہے؟');
    expect(await say('علی خان')).toContain('آپ کون سی سروس چاہتے ہیں؟');
    expect(await say('1')).toContain('آپ وزٹ کیوں کرنا چاہتے ہیں؟');
    expect(await say('بخار')).toContain('کیا میں یہ اپائنٹمنٹ بک کر دوں؟');
    expect(await say('جی ہاں')).toContain('آپ کی اپائنٹمنٹ بک ہو گئی ہے۔');
    const row = h.db.prepare('SELECT * FROM appointments').get() as any;
    expect(row).toMatchObject({ patient_name: 'علی خان', reason: 'بخار', starts_at: TUESDAY_10AM });
  });

  it('answers clinic FAQs from config only', async () => {
    expect(await say('What are your timings?')).toContain('Monday to Saturday, 9:00 AM to 7:00 PM');
    expect(await say('Where are you located?')).toContain('Lahore');
    expect(await say('How much is a tooth extraction?')).toContain('PKR 3,000');
    expect(await say('aap ke timings kya hain?')).toContain('9:00 AM');
    expect(h.conversationFor().mode).toBe('bot');
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);
  });

  it('never double-books: the second patient is offered free slots, picks one, and confirms', async () => {
    expect(await say('Book an appointment for Ali for dental check-up tomorrow at 10am')).toContain('Shall I book it?');
    expect(await say('yes')).toContain("You're booked!");

    const second = await say('Book an appointment for Bilal for general consultation tomorrow at 10am', { from: '923001111111' });
    // The slot is taken: the bot refuses it and offers the other free times that day.
    expect(second).toContain("That time isn't available");
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(1);
    expect(await say('1', { from: '923001111111' })).toContain('Shall I book it?');
    expect(await say('yes', { from: '923001111111' })).toContain("You're booked!");

    const rows = h.db.prepare('SELECT * FROM appointments ORDER BY id').all() as any[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ patient_name: 'Ali', starts_at: TUESDAY_10AM });
    expect(rows[1].patient_name).toBe('Bilal');
    expect(rows[1].starts_at).not.toBe(TUESDAY_10AM);
    expect(rows[1].status).toBe('booked');
  });

  it('reschedules an existing appointment after confirming the new time', async () => {
    const userId = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW).id;
    createAppointment(
      h.db,
      {
        userId,
        patientName: 'Ali Khan',
        reason: 'Dental check-up',
        startsAt: TUESDAY_10AM,
        endsAt: TUESDAY_10AM + 30 * 60_000,
      },
      TEST_NOW,
    );

    expect(await say('Reschedule my appointment to Friday 11am')).toContain('Shall I move your appointment?');
    expect(h.lastText()).toContain('Fri 9 Jan 2026');
    expect(await say('yes')).toContain('Your appointment has been moved.');
    const upcoming = listUpcomingAppointments(h.db, userId, TEST_NOW);
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0].startsAt).toBe(Date.UTC(2026, 0, 9, 6, 0, 0)); // Fri 9 Jan, 11:00 PKT
  });

  it('cancels an appointment only on explicit confirmation, and keeps it when the customer says not to cancel', async () => {
    const userId = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW).id;
    const appt = createAppointment(
      h.db,
      {
        userId,
        patientName: 'Ali Khan',
        reason: 'Dental check-up',
        startsAt: TUESDAY_10AM,
        endsAt: TUESDAY_10AM + 30 * 60_000,
      },
      TEST_NOW,
    );

    expect(await say('cancel my appointment')).toContain('Reply YES to cancel it or NO to keep it.');
    expect(await say("don't cancel")).toContain("I've kept your appointment as it is.");
    expect(listUpcomingAppointments(h.db, userId, TEST_NOW)).toHaveLength(1);

    expect(await say('cancel my appointment')).toContain('Reply YES to cancel it or NO to keep it.');
    expect(await say('yes')).toContain('has been cancelled');
    expect(listUpcomingAppointments(h.db, userId, TEST_NOW)).toHaveLength(0);
    const row = h.db.prepare('SELECT status FROM appointments WHERE id = ?').get(appt.id) as any;
    expect(row.status).toBe('cancelled');
  });

  it('hands over medical-advice questions to staff and pauses automatic replies', async () => {
    expect(await say('I have a rash. What medicine should I take?')).toContain("I can't give medical advice");
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('medical_advice');
    expect(h.fakeFetch.staffCalls()).toHaveLength(1);
    expect(h.fakeFetch.staffCalls()[0].body).toMatchObject({ event: 'human_handover_required', reason: 'medical_advice' });

    const sentBefore = h.whatsappBodies().length;
    await h.textOnly(
      { id: h.nextMessageId(), from: h.defaultFrom, type: 'text', text: { body: 'hello?' } },
      [{ wa_id: h.defaultFrom }],
    );
    expect(h.whatsappBodies()).toHaveLength(sentBefore);

    resumeBot(h.db, (h.db.prepare('SELECT id FROM users WHERE wa_id = ?').get(h.defaultFrom) as any).id, TEST_NOW);
    expect(await say('hello')).toContain('Candibly Demo Clinic');
  });

  it('sends the emergency reply for urgent symptoms that only the local analyzer catches', async () => {
    expect(await say('I feel like I might pass out')).toContain('This may be an emergency');
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('emergency');
  });

  it('hands over human requests and existing-appointment questions', async () => {
    expect(await say('I want to talk to a human')).toContain("I'm passing this chat to a team member.");
    expect(h.conversationFor().handoverReason).toBe('human_requested');

    const other = new Harness({ engineAi: new LocalAiClient() });
    try {
      await other.text('When is my appointment?', undefined);
      expect(other.lastText()).toContain("I'm not sure about that");
      expect(other.conversationFor().mode).toBe('human');
      expect(other.conversationFor().handoverReason).toBe('uncertain');
    } finally {
      other.close();
    }
  });
});
