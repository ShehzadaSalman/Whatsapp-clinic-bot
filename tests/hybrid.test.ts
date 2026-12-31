import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HttpAiClient, analysisSchema } from '../src/ai';
import { createAppointment, findOrCreateUser, listUpcomingAppointments, migrate } from '../src/db';
import { LocalAiClient } from '../src/local-ai';
import type { AiAnalyzeInput } from '../src/types';
import { INTERACTIVE_LIMITS, interactivePayload } from '../src/whatsapp';
import { Harness, TEST_NOW, TUESDAY_10AM, TUESDAY_9AM, makeConfig } from './helpers';

const HALF_HOUR = 30 * 60_000;
const ALL_DETAILS = 'Book Ali Khan for tooth extraction tomorrow at 10am, reason: wisdom tooth pain';

function appointments(h: Harness): any[] {
  return h.db.prepare('SELECT * FROM appointments ORDER BY id').all() as any[];
}

function takeSlot(h: Harness, startsAt: number, waId = '923009998888'): void {
  const other = findOrCreateUser(h.db, { waId }, TEST_NOW);
  createAppointment(
    h.db,
    { userId: other.id, patientName: 'Someone Else', reason: 'Fever', startsAt, endsAt: startsAt + HALF_HOUR },
    TEST_NOW,
  );
}

/** These run on the built-in rules, the analyzer used when no AI provider is configured. */
describe('hybrid booking without an AI provider', () => {
  let h: Harness;
  const say = async (text: string) => {
    await h.text(text);
    return h.lastText();
  };

  beforeEach(() => {
    h = new Harness({ engineAi: new LocalAiClient() });
  });

  afterEach(() => {
    h.close();
  });

  it('takes all details from one message, asks nothing else, and saves only after confirmation', async () => {
    const summary = await say(ALL_DETAILS);
    expect(summary).toContain('Name: Ali Khan');
    expect(summary).toContain('Service: Tooth extraction');
    expect(summary).toContain('Reason: wisdom tooth pain');
    expect(summary).toContain('Tue 6 Jan 2026, 10:00');
    expect(h.conversationFor()).toMatchObject({
      lastQuestion: 'confirm',
      flow: {
        action: 'book',
        name: 'Ali Khan',
        service: 'Tooth extraction',
        date: '2026-01-06',
        time: '10:00',
        reason: 'wisdom tooth pain',
      },
    });
    expect(appointments(h)).toHaveLength(0);

    await h.tap(h.optionId('Yes, book it'));
    expect(h.lastText()).toContain("You're booked!");
    expect(appointments(h)).toMatchObject([
      { patient_name: 'Ali Khan', service: 'Tooth extraction', reason: 'wisdom tooth pain', starts_at: TUESDAY_10AM },
    ]);
  });

  it.each([
    'My name is Ali Khan, I want a dental check-up tomorrow at 3pm because of bleeding gums',
    "Hi, I'm Ali Khan. Need a dental check-up tomorrow 3pm, reason is bleeding gums",
  ])('also understands all details without the word "book": %j', async (text) => {
    await say(text);
    expect(h.conversationFor()).toMatchObject({
      lastQuestion: 'confirm',
      flow: {
        name: 'Ali Khan',
        service: 'Dental check-up and cleaning',
        date: '2026-01-06',
        time: '15:00',
        reason: 'bleeding gums',
      },
    });
  });

  it('answers a question asked instead of a name, then asks for the name again', async () => {
    await say('I want to book an appointment');
    expect(h.conversationFor().lastQuestion).toBe('name');

    const sentBefore = h.whatsappBodies().length;
    await say('How much is a tooth extraction?');
    const replies = h.whatsappBodies().slice(sentBefore);
    expect(replies).toHaveLength(2);
    expect(replies[0].text.body).toContain('Tooth extraction: PKR 5,000');
    expect(replies[1].interactive.body.text).toContain('What is your full name?');
    expect(h.conversationFor()).toMatchObject({ lastQuestion: 'name', failedAttempts: 0, flow: { action: 'book' } });
    expect(h.conversationFor().flow?.name).toBeUndefined();

    // A question the clinic facts do not cover is not a name either.
    expect(await say('do you have parking?')).toContain("I don't have that information");
    expect(h.lastText()).toContain('What is your full name?');
    expect(h.conversationFor().flow?.name).toBeUndefined();
    expect(h.conversationFor().mode).toBe('bot');

    expect(await say('Ali Khan')).toContain('Which service would you like?');
    expect(h.conversationFor().flow?.name).toBe('Ali Khan');
  });

  it.each([
    ['actually make it 11:30', '11:30'],
    ['no, 4pm', '16:00'],
    ['change the time to 4pm', '16:00'],
  ])('shows a new summary when the time is changed with %j, and books only the new time', async (text, time) => {
    await say(ALL_DETAILS);
    const oldYes = h.optionId('Yes, book it');

    expect(await say(text)).toContain('Shall I book it?');
    expect(h.conversationFor().flow).toMatchObject({ name: 'Ali Khan', date: '2026-01-06', time });

    // The button on the outdated summary must not confirm anything.
    await h.tap(oldYes);
    expect(h.lastText()).toContain('no longer available');
    expect(appointments(h)).toHaveLength(0);

    await h.tap(h.optionId('Yes, book it'));
    expect(appointments(h)).toHaveLength(1);
    expect(new Date(appointments(h)[0].starts_at + 5 * 3_600_000).toISOString()).toContain(`T${time}`);
  });

  it('asks for a new time, keeping every other detail, when only told that the time should change', async () => {
    await say(ALL_DETAILS);
    expect(await say('I want to change the time')).toContain('These times are free on Tue 6 Jan 2026');
    expect(await say('12pm')).toContain('Shall I book it?');
    expect(h.lastText()).toContain('Name: Ali Khan');
  });

  it('offers only free slots when the requested one is taken, and books the tapped alternative', async () => {
    takeSlot(h, TUESDAY_10AM);
    expect(await say(ALL_DETAILS)).toContain("That time isn't available");
    expect(h.lastBody().interactive.type).toBe('list');
    expect(h.options().map((option) => option.id)).not.toContain(`slot:${TUESDAY_10AM}`);
    expect(h.conversationFor()).toMatchObject({ lastQuestion: 'time', flow: { name: 'Ali Khan', date: '2026-01-06' } });

    await h.tap(`slot:${TUESDAY_9AM}`);
    expect(h.lastText()).toContain('Shall I book it?');
    await h.tap(h.optionId('Yes, book it'));
    expect(appointments(h).map((row) => row.starts_at)).toEqual([TUESDAY_10AM, TUESDAY_9AM]);
  });

  it('refuses a slot that is taken between the summary and the confirmation', async () => {
    await say(ALL_DETAILS);
    takeSlot(h, TUESDAY_10AM);
    await h.tap(h.optionId('Yes, book it'));
    expect(h.lastText()).toContain('that slot was just taken');
    expect(appointments(h)).toHaveLength(1);
    expect(h.conversationFor().flow).toMatchObject({ name: 'Ali Khan', service: 'Tooth extraction' });
  });

  it.each([
    ['a closed day', 'Sunday', 'There are no free slots on Sun 11 Jan 2026', '2026-01-12'],
    ['a time outside opening hours', 'tomorrow at 11pm', "That time isn't available", '2026-01-06'],
  ])('rejects %s straight away and offers real alternatives', async (_label, when, message, offeredDate) => {
    await say('I want to book an appointment');
    await say('Ali Khan');
    await say('1');
    expect(await say(when)).toContain(message);
    expect(h.conversationFor().flow).toMatchObject({ date: offeredDate });
    expect(h.conversationFor().flow?.time).toBeUndefined();
  });

  it('rejects a past date and asks for another', async () => {
    await say('I want to book an appointment');
    await say('Ali Khan');
    await say('1');
    expect(await say('2025-12-01')).toContain('already passed');
    expect(h.conversationFor()).toMatchObject({ lastQuestion: 'date' });
    expect(h.conversationFor().flow?.date).toBeUndefined();
  });

  it('completes a booking by tapping, with typed answers only for name, date and reason', async () => {
    await say('hello');
    expect(h.options().map((option) => option.id)).toEqual(['menu:book', 'menu:appointments', 'menu:info']);
    await h.tap('menu:book');
    await say('Ali Khan');

    expect(h.lastBody().interactive.type).toBe('list');
    expect(h.options()).toHaveLength(5); // four services and Back
    await h.tap('service:general-consultation');
    await say('tomorrow');

    // Ten rows at most: eight slots, the next page, and Back.
    expect(h.options()).toHaveLength(10);
    await h.tap(h.optionId('More options'));
    expect(h.lastText()).toContain('9. Tue 6 Jan, 1:00');
    await h.tap(h.options()[0].id);
    expect(h.lastText()).toContain('reason for your visit');
    expect(await say('fever')).toContain('Service: General consultation');
    await h.tap(h.optionId('Yes, book it'));
    expect(appointments(h)).toHaveLength(1);
    expect(h.conversationFor()).toMatchObject({ flow: null, lastQuestion: null });
  });

  it('reads a typed number as an option on screen, or as an hour when no such option is shown', async () => {
    await say('Book Ali Khan for tooth extraction tomorrow, reason: tooth pain');
    expect(h.conversationFor().lastQuestion).toBe('time');
    expect(await say('11')).toContain('Tue 6 Jan 2026, 11:00');
    await say('change the time');
    expect(await say('2')).toContain('Tue 6 Jan 2026, 9:30');
  });

  it('ignores a repeated tap after the booking is saved', async () => {
    await say(ALL_DETAILS);
    const yes = h.optionId('Yes, book it');
    await h.tap(yes);
    await h.tap(yes);
    expect(h.lastText()).toContain('no longer available');
    expect(appointments(h)).toHaveLength(1);
  });

  it('does not save when the customer taps No', async () => {
    await say(ALL_DETAILS);
    await h.tap(h.optionId('No'));
    expect(h.lastText()).toContain("haven't booked anything");
    expect(appointments(h)).toHaveLength(0);
  });

  it('offers a human after two failed attempts and keeps the booking if the customer carries on', async () => {
    await say(ALL_DETAILS);
    expect(await say('xyzzy plugh')).toContain("didn't quite get that");
    expect(h.conversationFor().failedAttempts).toBe(1);
    expect(await say('blorp fizz')).toContain('Shall I pass this chat to a team member?');
    expect(h.conversationFor()).toMatchObject({ mode: 'bot', lastQuestion: 'offer_human' });
    expect(h.fakeFetch.staffCalls()).toHaveLength(0);

    await h.tap('human:no');
    expect(h.lastText()).toContain('Shall I book it?');
    expect(h.conversationFor()).toMatchObject({ failedAttempts: 0, flow: { name: 'Ali Khan' } });
  });

  it.each(['tap', 'type'])('hands over when the offer of a human is accepted by %s, without booking', async (how) => {
    await say(ALL_DETAILS);
    await say('xyzzy plugh');
    await say('blorp fizz');
    if (how === 'tap') await h.tap(h.optionId('Talk to a person'));
    else await say('yes');
    expect(h.conversationFor()).toMatchObject({ mode: 'human', handoverReason: 'human_requested' });
    expect(h.fakeFetch.staffCalls()).toHaveLength(1);
    expect(appointments(h)).toHaveLength(0);
  });

  it('starts the failed-attempt count again once a message is understood', async () => {
    await say('I want to book an appointment');
    await say('12345');
    await say('Ali Khan');
    expect(await say('hmm what')).not.toContain('Shall I pass this chat');
    expect(h.conversationFor().failedAttempts).toBe(1);
  });

  it('never takes the doctor as the patient, or a symptom as a service', async () => {
    await say('Book an appointment with Dr Bilal for tooth pain');
    expect(h.conversationFor().flow).toMatchObject({ reason: 'tooth pain' });
    expect(h.conversationFor().flow?.name).toBeUndefined();
    expect(h.conversationFor().flow?.service).toBeUndefined();
  });

  it('reschedules and cancels one of several appointments by tapping', async () => {
    const user = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW);
    for (const startsAt of [TUESDAY_9AM, TUESDAY_10AM]) {
      createAppointment(
        h.db,
        { userId: user.id, patientName: 'Ali Khan', reason: 'Fever', startsAt, endsAt: startsAt + HALF_HOUR },
        TEST_NOW,
      );
    }
    await h.tap('menu:reschedule');
    await h.tap(h.options()[0].id);
    expect(h.lastText()).toContain('What new date would you prefer?');
    await say('tomorrow');
    await h.tap(`slot:${TUESDAY_10AM + HALF_HOUR}`);
    await h.tap(h.optionId('Yes, move it'));
    expect(h.lastText()).toContain('has been moved');

    await h.tap('menu:cancel');
    await h.tap(h.options()[0].id);
    await h.tap(h.optionId('Yes, cancel it'));
    expect(listUpcomingAppointments(h.db, user.id, TEST_NOW).map((entry) => entry.startsAt)).toEqual([
      TUESDAY_10AM + HALF_HOUR,
    ]);
  });

  it("cannot touch another customer's appointment with a forged option ID", async () => {
    takeSlot(h, TUESDAY_10AM);
    const user = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW);
    for (const startsAt of [TUESDAY_9AM, TUESDAY_9AM + HALF_HOUR]) {
      createAppointment(
        h.db,
        { userId: user.id, patientName: 'Ali Khan', reason: 'Fever', startsAt, endsAt: startsAt + HALF_HOUR },
        TEST_NOW,
      );
    }
    await h.tap('menu:cancel');
    await h.tap('appointment:1');
    expect(h.lastText()).toContain('no longer available');
    expect(h.conversationFor().flow?.targetAppointmentId).toBeUndefined();
  });
});

describe('predefined options and going back', () => {
  let h: Harness;
  const say = async (text: string) => {
    await h.text(text);
    return h.lastText();
  };
  const pick = async (title: string) => {
    await h.tap(h.optionId(title));
    return h.lastText();
  };
  const titles = () => h.options().map((option) => option.title);
  /** Sends a message the way Meta does, with the customer's WhatsApp profile name. */
  const sayAs = (profile: string, body: string) =>
    h.textOnly({ id: `wamid.profile.${body}`, from: h.defaultFrom, type: 'text', text: { body } }, [
      { wa_id: h.defaultFrom, profile: { name: profile } },
    ]);

  beforeEach(() => {
    h = new Harness({ engineAi: new LocalAiClient() });
  });

  afterEach(() => {
    h.close();
  });

  it('books from the menu to the confirmation without typing anything', async () => {
    await sayAs('Ali Khan', 'hello');
    expect(titles()).toEqual(['Book appointment', 'My appointments', 'Help & info']);
    await pick('Book appointment');
    expect(titles()).toEqual(['Ali Khan', 'Another name', 'Back']);
    await pick('Ali Khan');
    await pick(titles().find((title) => title.startsWith('Tooth'))!);
    expect(titles()).toContain('Tue 6 Jan 2026');
    expect(titles()).not.toContain('Sun 11 Jan 2026');
    await pick('Tue 6 Jan 2026');
    await h.tap(`slot:${TUESDAY_10AM}`);
    await pick('Pain or discomfort');
    expect(titles()).toEqual(['Yes, book it', 'No', 'Back']);
    expect(await pick('Yes, book it')).toContain("You're booked!");
    expect(titles()).toEqual(['Main menu']);
    expect(appointments(h)).toMatchObject([
      { patient_name: 'Ali Khan', service: 'Tooth extraction', reason: 'Pain or discomfort', starts_at: TUESDAY_10AM },
    ]);
  });

  it('goes back one question at a time, from the confirmation to the main menu', async () => {
    await say(ALL_DETAILS);
    const asked = [];
    for (let step = 0; step < 6; step += 1) {
      await pick('Back');
      asked.push(h.conversationFor().lastQuestion);
    }
    expect(asked).toEqual(['reason', 'time', 'date', 'service', 'name', 'menu']);
    expect(h.conversationFor().flow).toBeNull();
    expect(appointments(h)).toHaveLength(0);
  });

  it('keeps the other answers when going back to change one', async () => {
    await say(ALL_DETAILS);
    await pick('Back');
    await pick('Back');
    await h.tap(`slot:${TUESDAY_9AM}`);
    const summary = await pick('Routine check-up');
    expect(summary).toContain('Name: Ali Khan');
    expect(summary).toContain('Service: Tooth extraction');
    expect(summary).toContain('Reason: Routine check-up');
    expect(summary).toContain('9:00');
  });

  it.each(['back', '0', 'Wapas', 'واپس'])('accepts typed %j as Back', async (text) => {
    await say('Book Ali Khan for tooth extraction');
    expect(h.conversationFor().lastQuestion).toBe('date');
    await say(text);
    expect(h.conversationFor().lastQuestion).toBe('service');
  });

  it('returns to the previous page of a long list before leaving it', async () => {
    await say('Book Ali Khan for tooth extraction tomorrow');
    await pick('More options');
    expect(h.conversationFor().flow?.listPage).toBe(1);
    await pick('Back');
    expect(h.conversationFor()).toMatchObject({ lastQuestion: 'time', flow: { listPage: 0 } });
    await pick('Back');
    expect(h.conversationFor().lastQuestion).toBe('date');
  });

  it('lets the customer type another name or reason, or go back to the list', async () => {
    await sayAs('Ali Khan', 'book');
    expect(await pick('Another name')).toContain("type the patient's full name");
    await pick('Back');
    expect(titles()).toContain('Ali Khan');
    await pick('Another name');
    await say('Sara Ahmed');
    expect(h.conversationFor()).toMatchObject({ lastQuestion: 'service', flow: { name: 'Sara Ahmed' } });

    await say('tooth extraction tomorrow at 10am');
    expect(h.conversationFor().lastQuestion).toBe('reason');
    await pick('Other reason');
    expect(await say('broken filling')).toContain('Reason: broken filling');
  });

  it('reads the next message as the name after an older "Another name" row is tapped', async () => {
    await say(ALL_DETAILS);
    await h.tap('name:other');
    expect(await say('Sara Ahmed')).toContain('Name: Sara Ahmed');
  });

  it('suggests names from earlier bookings, but never a profile name that is not a name', async () => {
    await say(ALL_DETAILS);
    await pick('Yes, book it');
    await sayAs('🔥 03001234567', 'book');
    expect(titles()).toEqual(['Ali Khan', 'Another name', 'Back']);
    expect(h.conversationFor().profileName).toBeNull();
  });

  it('answers from the information menu and leads back to it', async () => {
    await say('hello');
    await pick('Help & info');
    expect(titles()).toEqual([
      'Opening hours',
      'Prices',
      'Services',
      'Doctors',
      'Address',
      'Appointment length',
      'Talk to a person',
      'Back',
    ]);
    expect(await say('2')).toContain('Tooth extraction: PKR 5,000');
    expect(titles()).toEqual(['More info', 'Main menu']);
    await say('more info');
    expect(titles()).toContain('Doctors');
    await pick('Back');
    expect(titles()).toContain('Book appointment');
  });

  it('manages saved appointments from a submenu, with Back leading out again', async () => {
    await say('hello');
    expect(await pick('My appointments')).toContain("don't have any upcoming appointments");
    expect(titles()).toEqual(['Book appointment', 'Back']);

    await say(ALL_DETAILS);
    await pick('Yes, book it');
    await pick('Main menu');
    expect(await pick('My appointments')).toContain('10:00');
    await pick('Cancel appointment');
    expect(titles()).toEqual(['Yes, cancel it', 'No, keep it', 'Back']);
    await pick('Back');
    expect(titles()).toEqual(['Reschedule', 'Cancel appointment', 'Back']);
    await pick('Back');
    expect(titles()).toContain('Help & info');
    expect(appointments(h)).toMatchObject([{ status: 'booked' }]);
  });

  it('returns to the main menu from any step when the customer types "menu"', async () => {
    await say(ALL_DETAILS);
    await say('menu');
    expect(titles()).toContain('Book appointment');
    expect(h.conversationFor().flow).toBeNull();
  });
});

describe('fields from a hosted AI are checked in code', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.close();
  });

  it('drops a name the customer never wrote and a service the clinic does not offer', async () => {
    await h.text('book me in please', { intent: 'book', name: 'John Doe', service: 'Botox' });
    expect(h.lastText()).toContain('What is your full name?');
    expect(h.conversationFor().flow?.name).toBeUndefined();
    expect(h.conversationFor().flow?.service).toBeUndefined();
  });

  it('keeps a detail given alongside a question and answers the question', async () => {
    await h.text('book an appointment', { intent: 'book' });
    const before = h.whatsappBodies().length;
    await h.text("I'm Ali Khan, where are you?", { intent: 'faq', faq_topic: 'address', name: 'Ali Khan' });
    const bodies = h.whatsappBodies().slice(before);
    expect(bodies[0].text.body).toContain('Gulberg III');
    expect(bodies[1].interactive.body.text).toContain('Which service would you like?');
  });

  it('treats an unsure result as a failed attempt instead of an immediate handover', async () => {
    const unsure = { intent: 'other', needs_handover: true, handover_reason: 'uncertain' } as const;
    await h.text('mumble', unsure);
    expect(h.conversationFor().mode).toBe('bot');
    await h.text('mumble again', unsure);
    expect(h.options().map((option) => option.id)).toEqual(['human:yes', 'human:no']);
  });

  it('tells the AI what was asked and which slots are on offer', async () => {
    await h.text('book Ali tomorrow', {
      intent: 'book',
      name: 'Ali',
      service: 'Tooth extraction',
      date: '2026-01-06',
    });
    await h.text('the first one', { intent: 'provide_info', selected_slot: 1 });
    expect(h.ai.inputs[1]).toMatchObject({ lastQuestion: 'time' });
    expect(h.ai.inputs[1].offeredSlots).toHaveLength(20);
    expect(h.conversationFor().flow?.time).toBe('09:00');
  });
});

describe('structured JSON output', () => {
  const clinic = makeConfig().clinic;
  const input: AiAnalyzeInput = {
    text: 'tomorrow',
    languageHint: 'en',
    nowMs: TEST_NOW,
    clinic,
    flow: null,
    lastQuestion: 'date',
    offeredSlots: [],
    offeredAppointments: [],
  };
  const result = { language: 'en', intent: 'provide_info', name: null, service: null, date: '2026-01-06' };

  it.each([
    [
      'openai',
      { choices: [{ message: { content: JSON.stringify(result) } }] },
      (body: any) => body.response_format.json_schema.schema,
    ],
    [
      'anthropic',
      { content: [{ type: 'text', text: JSON.stringify(result) }] },
      (body: any) => body.output_config.format.schema,
    ],
    [
      'gemini',
      { candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] } }] },
      (body: any) => body.generationConfig.responseJsonSchema,
    ],
  ] as const)('sends the schema to %s and leaves unknown fields empty', async (provider, reply, schemaOf) => {
    let sent: any;
    const client = new HttpAiClient(
      { provider, apiKey: 'key', model: 'model', baseUrl: 'https://ai.example.test' },
      {
        fetchImpl: (async (_url: any, init: any) => {
          sent = JSON.parse(init.body);
          return new Response(JSON.stringify(reply), { status: 200 });
        }) as typeof fetch,
      },
    );
    const analysis = await client.analyze(input);
    expect(schemaOf(sent)).toEqual(analysisSchema(clinic));
    expect(analysis).toMatchObject({ date: '2026-01-06', name: null, service: null, reason: null, time: null });
  });

  it('requires every field and allows only configured services', () => {
    const schema = analysisSchema(clinic) as any;
    expect(schema.required).toEqual(Object.keys(schema.properties));
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.service.anyOf[0].enum).toEqual(clinic.services.map((service) => service.name));
  });
});

describe('WhatsApp limits and stored data', () => {
  it('keeps interactive messages within the limits Meta enforces', () => {
    const long = 'x'.repeat(5000);
    const buttons = interactivePayload({
      type: 'buttons',
      body: long,
      buttons: Array.from({ length: 5 }, (_, index) => ({ id: `b${index}`, title: long })),
    }) as any;
    expect(buttons.body.text).toHaveLength(INTERACTIVE_LIMITS.buttonsBody);
    expect(buttons.action.buttons).toHaveLength(3);
    expect(buttons.action.buttons[0].reply.title).toHaveLength(20);

    const list = interactivePayload({
      type: 'list',
      body: long,
      button: long,
      rows: Array.from({ length: 12 }, (_, index) => ({ id: `r${index}`, title: long, description: long })),
    }) as any;
    expect(list.body.text).toHaveLength(4096);
    expect(list.action.button).toHaveLength(20);
    expect(list.action.sections[0].rows).toHaveLength(10);
    expect(list.action.sections[0].rows[0].title).toHaveLength(24);
    expect(list.action.sections[0].rows[0].description).toHaveLength(72);
  });

  it.each(['en', 'ur', 'roman_ur'] as const)('has %s button labels that fit without being cut', async (language) => {
    const { render } = await import('../src/messages');
    const labels = ['menuAppointments', 'menuInfo', 'menuMain', 'buttonBack', 'buttonMoreInfo', 'buttonChooseDate'];
    labels.push('buttonChooseName', 'buttonChooseReason', 'buttonChooseTopic', 'optionOtherName', 'optionOtherReason');
    labels.push('infoHours', 'infoPrices', 'infoServices', 'infoDoctors', 'infoAddress', 'infoDuration');
    const keys = [...labels, 'menuBook', 'menuReschedule', 'menuCancel', 'buttonConfirmBook', 'buttonConfirmReschedule'];
    keys.push('buttonConfirmCancel', 'buttonNo', 'buttonKeep', 'buttonHuman', 'buttonContinue');
    keys.push('buttonChooseTime', 'buttonChooseService', 'buttonChooseAppointment', 'moreOptions');
    for (const key of keys) {
      const label = render(language, key);
      expect(label).not.toBe(key);
      expect(label.length, `${key}: ${label}`).toBeLessThanOrEqual(20);
    }
  });

  it('upgrades a database created by the previous version without losing rows', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, wa_id TEXT, bsuid TEXT, parent_bsuid TEXT,
        last_inbound_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE conversations (user_id INTEGER PRIMARY KEY REFERENCES users(id), language TEXT NOT NULL DEFAULT 'en',
        mode TEXT NOT NULL DEFAULT 'bot', flow_json TEXT, handover_reason TEXT, handover_at INTEGER, updated_at INTEGER NOT NULL);
      CREATE TABLE appointments (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, patient_name TEXT NOT NULL,
        reason TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'booked',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO users VALUES (1, '923001234567', NULL, NULL, NULL, 1, 1);
      INSERT INTO appointments VALUES (1, 1, 'Ali Khan', 'Fever', ${TUESDAY_10AM}, ${TUESDAY_10AM + HALF_HOUR}, 'booked', 1, 1);
    `);
    migrate(db);
    migrate(db); // safe to run on every start
    expect(listUpcomingAppointments(db, 1, TEST_NOW)).toMatchObject([{ patientName: 'Ali Khan', service: null }]);
    db.close();
  });
});
