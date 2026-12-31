import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SlotTakenError,
  createAppointment,
  findOrCreateUser,
  listUpcomingAppointments,
} from '../src/db';
import { Harness, TEST_NOW, TUESDAY_10AM, TUESDAY_9AM } from './helpers';

const TUESDAY_1130AM = Date.UTC(2026, 0, 6, 6, 30, 0);
const THIRTY_MIN = 30 * 60 * 1000;
const OTHER_PATIENT = '923001111111';
const THIRD_PATIENT = '923002222222';

async function book(
  h: Harness,
  input: {
    from?: string;
    name?: string;
    service?: string;
    reason?: string;
    date?: string;
    time?: string;
  } = {},
): Promise<void> {
  const from = input.from ?? h.defaultFrom;
  const name = input.name ?? 'Ali Khan';
  const service = input.service ?? 'Dental check-up and cleaning';
  const reason = input.reason ?? 'Dental check-up';
  const date = input.date ?? '2026-01-06';
  const time = input.time ?? '10:00';
  await h.text(
    `Please book ${name} for ${reason} on ${date} at ${time}`,
    { intent: 'book', name, service, reason, date, time },
    { from },
  );
  expect(h.lastText()).toContain('Shall I book it?');
  expect(h.lastText()).toContain('Reply YES to confirm or NO to cancel.');
  await h.text('yes', { intent: 'confirm' }, { from });
  expect(h.lastText()).toContain('booked');
}

describe('booking state machine and double-booking protection', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.close();
  });

  it('collects name, service, date, time and reason step by step, repeats the summary, and saves only after YES', async () => {
    await h.text('I want to book an appointment', { intent: 'book', language: 'en' });
    expect(h.lastText()).toContain('What is your full name?');

    await h.text('Ali Khan', { intent: 'provide_info', name: 'Ali Khan' });
    expect(h.lastText()).toContain('Which service would you like?');

    await h.text('Dental check-up', { intent: 'provide_info', service: 'Dental check-up and cleaning' });
    expect(h.lastText()).toContain('What date would you prefer?');

    await h.text('tomorrow', { intent: 'provide_info', date: '2026-01-06' });
    expect(h.lastText()).toContain('These times are free on Tue 6 Jan 2026');

    await h.text('10am', { intent: 'provide_info', time: '10:00' });
    expect(h.lastText()).toContain('Ali Khan');
    expect(h.lastText()).toContain('reason for your visit');

    await h.text('Dental check-up', { intent: 'provide_info', reason: 'Dental check-up' });
    const summary = h.lastText();
    expect(summary).toContain('Name: Ali Khan');
    expect(summary).toContain('Service: Dental check-up and cleaning');
    expect(summary).toContain('Reason: Dental check-up');
    expect(summary).toContain('Tue 6 Jan 2026');
    expect(summary).toContain('10:00');
    expect(summary).toContain('Shall I book it?');

    // Nothing is saved before explicit confirmation.
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);
    expect(h.conversationFor().flow?.step).toBe('confirm');

    await h.text('yes', { intent: 'confirm' });
    expect(h.lastText()).toContain("You're booked!");
    expect(h.lastText()).toContain('Ali Khan');
    expect(h.lastText()).toContain('Dental check-up');

    const rows = h.db.prepare('SELECT * FROM appointments').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      patient_name: 'Ali Khan',
      service: 'Dental check-up and cleaning',
      reason: 'Dental check-up',
      starts_at: TUESDAY_10AM,
      ends_at: TUESDAY_10AM + THIRTY_MIN,
      status: 'booked',
    });
    expect(h.conversationFor().flow).toBeNull();
  });

  it('does not treat an ambiguous "ok" as confirmation and lets the customer decline', async () => {
    await h.text(
      'Book Ali for a dental check-up tomorrow at 10am',
      { intent: 'book', name: 'Ali', service: 'Dental check-up and cleaning', reason: 'Dental check-up', date: '2026-01-06', time: '10:00' },
    );
    expect(h.lastText()).toContain('Shall I book it?');

    await h.text('ok', { intent: 'provide_info' });
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);
    expect(h.lastText()).toContain('Shall I book it?'); // summary repeated, still waiting

    await h.text('no', { intent: 'deny' });
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);
    expect(h.lastText()).toContain("haven't booked anything");
    expect(h.conversationFor().flow).toBeNull();
  });

  it('forces a fresh confirmation when the customer changes a detail while confirming', async () => {
    await h.text(
      'Book Ali for a dental check-up tomorrow at 10am',
      { intent: 'book', name: 'Ali', service: 'Dental check-up and cleaning', reason: 'Dental check-up', date: '2026-01-06', time: '10:00' },
    );
    await h.text('yes, but make it 11:30', { intent: 'confirm', time: '11:30' });

    expect(h.lastText()).toContain('Shall I book it?');
    expect(h.lastText()).toContain('11:30');
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(0);

    await h.text('yes', { intent: 'confirm' });
    expect((h.db.prepare('SELECT starts_at FROM appointments').get() as any).starts_at).toBe(TUESDAY_1130AM);
  });

  it('offers only free slots when the requested time is taken and never double-books', async () => {
    await book(h, { from: OTHER_PATIENT, name: 'First Patient', reason: 'General consultation', time: '10:00' });

    await h.text(
      'Book Sara for a general consultation tomorrow at 10am',
      { intent: 'book', name: 'Sara', service: 'General consultation', reason: 'General consultation', date: '2026-01-06', time: '10:00' },
    );
    const unavailable = h.lastText();
    expect(unavailable).toContain("That time isn't available");
    expect(unavailable).toContain('These times are free:');
    expect(unavailable).toContain('9:00');
    expect(unavailable).not.toContain('10:00');

    const offeredIso = h.conversationFor().flow?.offeredSlots ?? [];
    expect(offeredIso.length).toBeGreaterThan(3);
    expect(offeredIso).not.toContain(new Date(TUESDAY_10AM).toISOString());
    expect(offeredIso).toContain(new Date(TUESDAY_10AM + THIRTY_MIN).toISOString()); // 10:30 is free

    // A typed option number is handled like a tap, without the AI.
    const analyzed = h.ai.inputs.length;
    await h.text('1');
    expect(h.ai.inputs).toHaveLength(analyzed);
    expect(h.lastText()).toContain('Shall I book it?');
    expect(h.lastText()).toContain('9:00');

    await h.text('yes', { intent: 'confirm' });
    expect(h.lastText()).toContain("You're booked!");

    const rows = h.db.prepare('SELECT starts_at, status FROM appointments ORDER BY starts_at').all() as any[];
    expect(rows).toEqual([
      { starts_at: TUESDAY_9AM, status: 'booked' },
      { starts_at: TUESDAY_10AM, status: 'booked' },
    ]);

    // Even bypassing the conversation engine, the database refuses a duplicate.
    const sara = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW);
    expect(() =>
      createAppointment(
        h.db,
        {
          userId: sara.id,
          patientName: 'Sara',
          reason: 'Duplicate attempt',
          startsAt: TUESDAY_10AM,
          endsAt: TUESDAY_10AM + THIRTY_MIN,
        },
        TEST_NOW,
      ),
    ).toThrow(SlotTakenError);
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(2);
  });

  it('rejects an offered slot that someone else took before the customer selected it', async () => {
    await book(h, { from: OTHER_PATIENT, name: 'First Patient', reason: 'General consultation', time: '10:00' });

    await h.text(
      'Book Sara for a general consultation tomorrow at 10am',
      { intent: 'book', name: 'Sara', service: 'General consultation', reason: 'General consultation', date: '2026-01-06', time: '10:00' },
    );
    expect(h.lastText()).toContain('9:00');
    expect(h.conversationFor().flow?.offeredSlots?.[0]).toBe(new Date(TUESDAY_9AM).toISOString());

    // Someone else books 9:00 after it was offered to Sara but before she replies.
    const third = findOrCreateUser(h.db, { waId: THIRD_PATIENT }, TEST_NOW);
    createAppointment(
      h.db,
      {
        userId: third.id,
        patientName: 'Third Patient',
        reason: 'Tooth extraction',
        startsAt: TUESDAY_9AM,
        endsAt: TUESDAY_9AM + THIRTY_MIN,
      },
      TEST_NOW,
    );

    await h.text('1', { intent: 'provide_info' });
    expect(h.lastText()).toContain('just taken');
    expect(h.lastText()).toContain('9:30'); // the first still-free slot
    const refreshed = h.conversationFor().flow?.offeredSlots ?? [];
    expect(refreshed).not.toContain(new Date(TUESDAY_9AM).toISOString());
    expect(refreshed[0]).toBe(new Date(TUESDAY_9AM + THIRTY_MIN).toISOString());
    expect(refreshed).not.toContain(new Date(TUESDAY_10AM).toISOString());
    expect(
      (h.db.prepare('SELECT COUNT(*) AS n FROM appointments WHERE user_id = ?').get(findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW).id) as any).n,
    ).toBe(0);
    expect(h.conversationFor().flow?.step).toBe('collect');

    // Choosing a still-free slot from the refreshed list works.
    await h.text('1', { intent: 'provide_info' });
    expect(h.lastText()).toContain('Shall I book it?');
    expect(h.lastText()).toContain('9:30');
    await h.text('yes', { intent: 'confirm' });
    expect(h.lastText()).toContain("You're booked!");
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM appointments').get() as any).n).toBe(3);
  });

  it('reschedules the only upcoming appointment after confirmation, keeping one row and freeing the old slot', async () => {
    await book(h);
    const before = h.db.prepare('SELECT * FROM appointments').get() as any;

    await h.text('I need to reschedule my appointment', { intent: 'reschedule' });
    expect(h.lastText()).toContain('What new date would you prefer?');
    expect(h.lastText()).toContain('10:00');

    await h.text('tomorrow at 11:30', { intent: 'provide_info', date: '2026-01-06', time: '11:30' });
    expect(h.lastText()).toContain('New time: Tue 6 Jan 2026');
    expect(h.lastText()).toContain('11:30');
    expect(h.lastText()).toContain('10:00');
    expect(h.lastText()).toContain('Shall I move your appointment?');

    // Still unchanged until explicit YES.
    expect((h.db.prepare('SELECT starts_at FROM appointments').get() as any).starts_at).toBe(TUESDAY_10AM);

    await h.text('yes', { intent: 'confirm' });
    expect(h.lastText()).toContain('moved');
    const rows = h.db.prepare('SELECT * FROM appointments').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(before.id);
    expect(rows[0].starts_at).toBe(TUESDAY_1130AM);
    expect(rows[0].ends_at).toBe(TUESDAY_1130AM + THIRTY_MIN);
    expect(rows[0].status).toBe('booked');
    expect(h.conversationFor().flow).toBeNull();

    // The old 10:00 slot is now genuinely free.
    await book(h, { from: OTHER_PATIENT, name: 'Second Patient', reason: 'General consultation', time: '10:00' });
    expect((h.db.prepare(`SELECT COUNT(*) AS n FROM appointments WHERE status = 'booked'`).get() as any).n).toBe(2);
  });

  it('cancels after confirmation and frees the slot for someone else', async () => {
    await book(h);

    await h.text('Please cancel my appointment', { intent: 'cancel' });
    expect(h.lastText()).toContain('Cancel this appointment?');
    expect(h.lastText()).toContain('Tue 6 Jan 2026');
    expect(h.lastText()).toContain('Reply YES to cancel it or NO to keep it.');
    expect((h.db.prepare('SELECT status FROM appointments').get() as any).status).toBe('booked');

    await h.text('yes', { intent: 'confirm' });
    expect(h.lastText()).toContain('has been cancelled');
    expect((h.db.prepare('SELECT status FROM appointments').get() as any).status).toBe('cancelled');

    // Cancelled rows do not hold the slot: a new patient can book 10:00.
    await book(h, { from: OTHER_PATIENT, name: 'Second Patient', reason: 'General consultation', time: '10:00' });
    const rows = h.db.prepare('SELECT status, starts_at FROM appointments ORDER BY id').all() as any[];
    expect(rows).toEqual([
      { status: 'cancelled', starts_at: TUESDAY_10AM },
      { status: 'booked', starts_at: TUESDAY_10AM },
    ]);
  });

  it('lets a customer with several appointments choose which one to cancel', async () => {
    await book(h, { time: '10:00' });
    await book(h, { time: '12:00' });
    const defaultUser = findOrCreateUser(h.db, { waId: h.defaultFrom }, TEST_NOW);
    expect(listUpcomingAppointments(h.db, defaultUser.id, TEST_NOW)).toHaveLength(2);

    await h.text('cancel my appointment', { intent: 'cancel' });
    expect(h.lastText()).toContain('more than one upcoming appointment');
    expect(h.lastText()).toContain('1. Tue 6 Jan 2026');
    expect(h.lastText()).toContain('10:00');
    expect(h.lastText()).toContain('2.');
    expect(h.lastText()).toContain('12:00');

    await h.text('2', { intent: 'provide_info' });
    expect(h.lastText()).toContain('Cancel this appointment?');
    expect(h.lastText()).toContain('12:00');

    await h.text('yes', { intent: 'confirm' });
    const rows = h.db.prepare('SELECT starts_at, status FROM appointments ORDER BY starts_at').all() as any[];
    expect(rows[0]).toEqual({ starts_at: TUESDAY_10AM, status: 'booked' });
    expect(rows[1].status).toBe('cancelled');
    expect(new Date(rows[1].starts_at).getUTCHours()).toBe(7); // 12:00 PKT = 07:00 UTC
  });

  it('handles a booking intent that already contains all details in one message', async () => {
    await book(h, { name: 'One Shot', reason: 'Minor wound dressing', time: '13:00' });
    const row = h.db.prepare('SELECT * FROM appointments').get() as any;
    expect(row.patient_name).toBe('One Shot');
    expect(row.reason).toBe('Minor wound dressing');
    expect(row.starts_at).toBe(Date.UTC(2026, 0, 6, 8, 0, 0)); // 13:00 PKT
  });
});
