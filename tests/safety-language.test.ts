import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createAppointment,
  deleteUserData,
  findOrCreateUser,
  getConversation,
  resumeBot,
} from '../src/db';
import { Harness, TEST_NOW } from './helpers';

describe('language handling, safety, handover and privacy', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.close();
  });

  it('replies in Roman Urdu and learns the language for later turns', async () => {
    await h.text('Assalam o alaikum', { intent: 'greeting', language: 'roman_ur' });
    expect(h.lastText()).toContain('Assalam-o-Alaikum!');
    expect(h.lastText()).toContain('Candibly Demo Clinic');
    expect(h.conversationFor().language).toBe('roman_ur');

    await h.text('Ali Khan dental check-up ke liye kal 10 baje appointment book karni hai', {
      intent: 'book',
      language: 'roman_ur',
      name: 'Ali Khan',
      service: 'Dental check-up and cleaning',
      reason: 'Dental check-up',
      date: '2026-01-06',
      time: '10:00',
    });
    expect(h.ai.inputs[1].languageHint).toBe('roman_ur');
    expect(h.lastText()).toContain('Kya main yeh appointment book kar doon?');
    expect(h.lastText()).toContain('Naam: Ali Khan');
    expect(h.lastText()).toContain('Waqt:');

    await h.text('haan', { intent: 'confirm', language: 'roman_ur' });
    expect(h.lastText()).toContain('Aap ki appointment book ho gayi hai.');
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(1);
  });

  it('replies in Urdu script', async () => {
    await h.text('السلام علیکم', { intent: 'greeting', language: 'ur' });
    expect(h.lastText()).toContain('خوش آمدید');
    expect(h.conversationFor().language).toBe('ur');

    await h.text('مجھے اپائنٹمنٹ بک کرنی ہے', { intent: 'book', language: 'ur' });
    expect(h.ai.inputs[1].languageHint).toBe('ur');
    expect(h.lastText()).toContain('آپ کا پورا نام کیا ہے؟');
  });

  it('answers only from clinic facts and ignores unsupported AI-drafted replies', async () => {
    await h.text('What are your opening hours?', {
      intent: 'faq',
      faq_topic: 'hours',
      reply: 'We are open 24/7 and everything is free.',
    });
    expect(h.lastText()).toContain('Monday to Saturday, 9:00 AM to 7:00 PM');
    expect(h.lastText()).not.toContain('24/7');
    expect(h.conversationFor().mode).toBe('bot');

    await h.text('How much is a dental check-up?', {
      intent: 'faq',
      faq_topic: 'prices',
      reply: 'It costs 1 rupee.',
    });
    expect(h.lastText()).toContain('Dental check-up and cleaning: PKR 3,000');
    expect(h.lastText()).not.toContain('1 rupee');
    expect(h.conversationFor().mode).toBe('bot');
  });

  it('hands over medical-advice questions, pauses auto-replies, notifies staff without PII, and resumes only after staff action', async () => {
    const userId = () => (h.db.prepare('SELECT id FROM users WHERE wa_id = ?').get(h.defaultFrom) as any).id;

    await h.text('I have a rash. What medicine should I take?', {
      intent: 'faq',
      needs_handover: true,
      handover_reason: 'medical_advice',
    });

    expect(h.lastText()).toContain("I can't give medical advice or a diagnosis");
    expect(h.lastText()).toContain('passing this chat to a team member');
    let conv = h.conversationFor();
    expect(conv.mode).toBe('human');
    expect(conv.handoverReason).toBe('medical_advice');
    expect(conv.flow).toBeNull();

    expect(h.fakeFetch.staffCalls()).toHaveLength(1);
    const staffAlert = h.fakeFetch.staffCalls()[0];
    expect(staffAlert.headers.authorization).toBe('Bearer staff-secret-token');
    expect(staffAlert.body).toMatchObject({
      event: 'human_handover_required',
      customerRef: `U${userId()}`,
      reason: 'medical_advice',
      autoRepliesPaused: true,
    });
    expect(JSON.stringify(staffAlert.body)).not.toContain(h.defaultFrom);
    expect(JSON.stringify(staffAlert.body)).not.toContain('rash');

    const bodiesBefore = h.whatsappBodies().length;
    const aiBefore = h.ai.inputs.length;

    // While paused, inbound messages are neither sent to AI nor auto-answered.
    await h.textOnly(
      { id: h.nextMessageId(), from: h.defaultFrom, type: 'text', text: { body: 'Is anyone there?' } },
      [{ wa_id: h.defaultFrom }],
    );
    expect(h.whatsappBodies()).toHaveLength(bodiesBefore);
    expect(h.ai.inputs).toHaveLength(aiBefore);
    expect(h.fakeFetch.staffCalls()).toHaveLength(1);
    expect(h.logs.some((line) => line.includes('inbound_auto_reply_paused'))).toBe(true);

    // Only an explicit staff resume turns the bot back on.
    resumeBot(h.db, userId(), h.clock.nowMs);
    conv = h.conversationFor();
    expect(conv.mode).toBe('bot');
    expect(conv.handoverReason).toBeNull();

    await h.text('hello again', { intent: 'greeting' });
    expect(h.ai.inputs).toHaveLength(aiBefore + 1);
    expect(h.whatsappBodies()).toHaveLength(bodiesBefore + 1);
    expect(h.lastText()).toContain('Candibly Demo Clinic');
  });

  it('hands over when the customer explicitly asks for a person', async () => {
    await h.text('Can I talk to a real person please?', { intent: 'handover' });
    expect(h.lastText()).toContain('passing this chat to a team member');
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('human_requested');
    expect(h.fakeFetch.staffCalls()[0].body.reason).toBe('human_requested');
  });

  it('hands over when the answer is outside clinic facts', async () => {
    await h.text('Do you offer MRI scans?', { intent: 'faq', faq_topic: 'other' });
    expect(h.lastText()).toContain("I'm not sure about that");
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('uncertain');
    expect(h.fakeFetch.staffCalls()[0].body.reason).toBe('uncertain');
  });

  it('redirects possible emergencies to local emergency services before calling AI, and notifies staff', async () => {
    await h.inbound(
      {
        id: h.nextMessageId(),
        from: h.defaultFrom,
        type: 'text',
        text: { body: 'I have severe chest pain and cannot breathe' },
      },
      undefined,
      [{ wa_id: h.defaultFrom }],
    );

    expect(h.ai.inputs).toHaveLength(0);
    expect(h.lastText()).toContain('contact your local emergency services immediately');
    expect(h.lastText()).toContain('Rescue 1122');
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('emergency');
    expect(h.fakeFetch.staffCalls()[0].body.reason).toBe('emergency');
  });

  it('also treats an AI-flagged emergency as an emergency handover', async () => {
    await h.text('I feel like I might pass out', { intent: 'other', emergency: true });
    expect(h.ai.inputs).toHaveLength(1);
    expect(h.lastText()).toContain('contact your local emergency services immediately');
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('emergency');
  });

  it('pauses and notifies staff if the AI provider fails', async () => {
    await h.text('hello', new Error('provider unavailable'));
    expect(h.lastText()).toContain("having trouble right now");
    expect(h.lastText()).toContain('passing this chat to a team member');
    expect(h.conversationFor().mode).toBe('human');
    expect(h.conversationFor().handoverReason).toBe('ai_error');
    expect(h.fakeFetch.staffCalls()[0].body.reason).toBe('ai_error');
    expect(h.logs.some((line) => line.includes('ai_analysis_failed'))).toBe(true);
    expect(h.logs.join('\n')).not.toContain('provider unavailable');
  });

  it('logs no message contents or full phone numbers, and deletes exactly one person on request', async () => {
    await h.text('Book Ali Khan for a dental check-up tomorrow at 10am', {
      intent: 'book',
      name: 'Ali Khan',
      service: 'Dental check-up and cleaning',
      reason: 'Dental check-up',
      date: '2026-01-06',
      time: '10:00',
    });
    await h.text('yes', { intent: 'confirm' });
    expect(h.lastText()).toContain("You're booked!");

    const logText = h.logs.join('\n');
    expect(logText).not.toContain(h.defaultFrom);
    expect(logText).not.toContain('Ali Khan');
    expect(logText).not.toContain('Dental check-up');
    expect(logText).not.toContain('tomorrow at 10am');

    const defaultUser = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW);
    const otherUser = findOrCreateUser(h.db, { waId: '923009876543' }, TEST_NOW);
    getConversation(h.db, otherUser.id, TEST_NOW);
    createAppointment(
      h.db,
      {
        userId: otherUser.id,
        patientName: 'Other Patient',
        reason: 'General consultation',
        startsAt: Date.UTC(2026, 0, 6, 7, 0, 0),
        endsAt: Date.UTC(2026, 0, 6, 7, 30, 0),
      },
      TEST_NOW,
    );

    const counts = deleteUserData(h.db, defaultUser.id);
    expect(counts).toEqual({
      userId: defaultUser.id,
      users: 1,
      conversations: 1,
      appointments: 1,
      processedMessages: 2,
      outboundMessages: 2,
    });

    expect((h.db.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n).toBe(1);
    expect((h.db.prepare('SELECT id FROM users').get() as any).id).toBe(otherUser.id);
    expect((h.db.prepare('SELECT user_id FROM appointments').all() as any[]).map((r) => r.user_id)).toEqual([
      otherUser.id,
    ]);
    expect((h.db.prepare('SELECT user_id FROM conversations').all() as any[]).map((r) => r.user_id)).toEqual([
      otherUser.id,
    ]);
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM processed_messages').get() as any).n).toBe(0);
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM outbound_messages').get() as any).n).toBe(0);
  });
});
