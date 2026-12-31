import { DateTime } from 'luxon';
import type { AiClient } from './ai';
import {
  AppointmentNotActiveError,
  SlotTakenError,
  cancelAppointment,
  createAppointment,
  getAppointment,
  getConversation,
  listBookedStartTimes,
  listUpcomingAppointments,
  rescheduleAppointment,
  saveConversation,
  type Db,
} from './db';
import type { Logger } from './logger';
import { render } from './messages';
import {
  addDays,
  clinicToday,
  formatDateLabel,
  formatDateTime,
  formatSlot,
  isValidSlotInstant,
  localParts,
  localToUtcMs,
  theoreticalSlotsForDate,
} from './time';
import type {
  AiAnalysis,
  AiAnalyzeInput,
  Appointment,
  Clinic,
  Conversation,
  FaqTopic,
  Flow,
  HandleResult,
  Language,
  OfferedAppointment,
  OfferedSlot,
  User,
} from './types';

const EMERGENCY_PATTERNS: RegExp[] = [
  /\b(emergency|medical emergency|chest pain|heart attack|stroke|can'?t breathe|cannot breathe|difficulty breathing|trouble breathing|severe bleeding|bleeding heavily|unconscious|unresponsive|seizure|suicid\w*|overdose|anaphylaxis|severe allergic reaction)\b/i,
  /\b(seene|sine|chest)\s+(mein|me|mai)\s+(dard|pain)\b/i,
  /\b(saans|sans)\s+(nahi|na)\s+(aa|le|rahi|raha)\b/i,
  /\b(khoon|khun)\s+(bah|beh|bohat|bohot|zyada)\b/i,
  /\b(behosh|bay hosh|be-hosh|mirgi|heart attack|dil ka daura)\b/i,
  /ایمرجنسی|سانس\s+نہیں|سانس\s+لینے\s+میں|سانس\s+میں\s+تکلیف|سینے\s+میں\s+درد|دل\s+کا\s+دورہ|فالج|بے\s*ہوش|مرگی|خون\s+(زیادہ|بہہ)|خودکشی|زہر\s+کھا/,
];

const YES_REPLIES = new Set([
  'yes',
  'y',
  'yeah',
  'yep',
  'yes please',
  'yes confirm',
  'confirm',
  'confirmed',
  'go ahead',
  'haan',
  'han',
  'ha',
  'haan ji',
  'han ji',
  'ji',
  'jee',
  'jee haan',
  'ji haan',
  'theek hai',
  'thik hai',
  'theek',
  'bilkul',
  'ہاں',
  'جی',
  'جی ہاں',
  'ہاں جی',
  'ٹھیک ہے',
  'جی ٹھیک ہے',
  'کنفرم',
]);

const NO_REPLIES = new Set([
  'no',
  'n',
  'nope',
  'nah',
  'nahi',
  'nahin',
  'na',
  'na ji',
  'nahi ji',
  'never mind',
  'nevermind',
  'stop',
  'abort',
  'cancel this request',
  'cancel request',
  'rehne do',
  'rehne dein',
  'rehne de',
  'نہیں',
  'نہیں جی',
  'نہ',
  'رہنے دیں',
  'رہنے دو',
  'منسوخ',
]);

const BOOK_YES_PHRASES = new Set(['book it', 'book it please', 'please book it', 'book']);
const ABORT_PHRASES = new Set(['cancel', 'cancel it', 'cancel this', 'cancel booking', 'cancel appointment', 'cancel this request']);
const CANCEL_CONFIRM_PHRASES = new Set([
  'cancel',
  'cancel it',
  'cancel appointment',
  'cancel my appointment',
  'yes cancel',
  'cancel kar dein',
  'cancel kar do',
  'کینسل کر دیں',
  'کینسل کر دو',
]);

export function detectEmergency(text: string): boolean {
  return EMERGENCY_PATTERNS.some((pattern) => pattern.test(text));
}

function detectFallbackLanguage(text: string, current: Language): Language {
  if (/[\u0600-\u06FF]/.test(text)) return 'ur';
  if (/\b(emergency|seene|saans|behosh|khoon|dil ka daura|madad)\b/i.test(text)) return 'roman_ur';
  return current;
}

function normalizeShortReply(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.!?,;:"'۔،؟]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function numericChoice(text: string): number | null {
  const match = text.trim().match(/^(\d{1,2})[.)]?$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function formatTimeLabel(time: string): string {
  const dt = DateTime.fromFormat(time, 'HH:mm', { zone: 'utc' });
  return dt.isValid ? dt.setLocale('en-GB').toFormat('h:mm a') : time;
}

export interface EngineDeps {
  db: Db;
  ai: AiClient;
  clinic: Clinic;
  logger?: Logger;
}

export class ConversationEngine {
  private readonly db: Db;
  private readonly ai: AiClient;
  private readonly clinic: Clinic;
  private readonly logger?: Logger;

  constructor(deps: EngineDeps) {
    this.db = deps.db;
    this.ai = deps.ai;
    this.clinic = deps.clinic;
    this.logger = deps.logger;
  }

  /** Non-text messages get a short text-only prompt and never reach the AI. */
  handleUnsupported(user: User, nowMs: number): HandleResult {
    const conv = getConversation(this.db, user.id, nowMs);
    if (conv.mode === 'human') return { replies: [] };
    return { replies: [render(conv.language, 'unsupported')] };
  }

  async handleText(user: User, rawText: string, nowMs: number): Promise<HandleResult> {
    let conv = getConversation(this.db, user.id, nowMs);
    if (conv.mode === 'human') return { replies: [] };

    const text = rawText.trim().slice(0, 4096);
    if (!text) return this.handleUnsupported(user, nowMs);

    // Deterministic safety net before any AI call: emergencies never wait on a model.
    if (detectEmergency(text)) {
      const language = detectFallbackLanguage(text, conv.language);
      if (language !== conv.language) conv = saveConversation(this.db, user.id, { language }, nowMs);
      return {
        replies: [render(conv.language, 'emergency')],
        handover: { reason: 'emergency' },
      };
    }

    const analysisInput = this.buildAnalysisInput(user.id, conv, text, nowMs);
    let ai: AiAnalysis;
    try {
      ai = await this.ai.analyze(analysisInput);
    } catch (error: any) {
      this.logger?.warn('ai_analysis_failed', {
        userId: user.id,
        error: error?.name ?? 'Error',
        status: error?.status ?? null,
      });
      return {
        replies: [render(conv.language, 'aiError')],
        handover: { reason: 'ai_error' },
      };
    }

    // Language is the only thing persisted before a possible handover.
    conv = saveConversation(this.db, user.id, { language: ai.language }, nowMs);
    const language = conv.language;

    if (ai.emergency) {
      return { replies: [render(language, 'emergency')], handover: { reason: 'emergency' } };
    }

    if (ai.needs_handover || ai.intent === 'handover' || ai.handover_reason) {
      return this.handoverFromAnalysis(conv, ai);
    }

    if (conv.flow) {
      return this.continueFlow(user, conv, conv.flow, ai, text, nowMs);
    }
    return this.startIntent(user, conv, ai, text, nowMs);
  }

  private handoverFromAnalysis(conv: Conversation, ai: AiAnalysis): HandleResult {
    const language = conv.language;
    const reason = ai.handover_reason ?? (ai.intent === 'handover' ? 'human_requested' : 'uncertain');
    if (reason === 'emergency') {
      return { replies: [render(language, 'emergency')], handover: { reason: 'emergency' } };
    }
    if (reason === 'medical_advice') {
      return { replies: [render(language, 'medicalHandover')], handover: { reason } };
    }
    if (reason === 'human_requested' || ai.intent === 'handover') {
      return { replies: [render(language, 'handoverRequest')], handover: { reason: 'human_requested' } };
    }
    return { replies: [render(language, 'handoverUnsure')], handover: { reason } };
  }

  private buildAnalysisInput(userId: number, conv: Conversation, text: string, nowMs: number): AiAnalyzeInput {
    const flow = conv.flow;
    const offeredSlots: OfferedSlot[] = (flow?.offeredSlots ?? []).map((iso, index) => {
      const ms = Date.parse(iso);
      return { index: index + 1, iso, label: formatSlot(ms, this.clinic.timezone) };
    });
    const offeredAppointments: OfferedAppointment[] = this.offeredAppointments(userId, flow, nowMs).map(
      (appointment, index) => ({
        index: index + 1,
        id: appointment.id,
        label: formatDateTime(appointment.startsAt, this.clinic.timezone),
      }),
    );
    return {
      text,
      languageHint: conv.language,
      nowMs,
      clinic: this.clinic,
      flow,
      offeredSlots,
      offeredAppointments,
    };
  }

  private buildOfferedAppointments(appointments: Appointment[]): OfferedAppointment[] {
    return appointments.map((appointment, index) => ({
      index: index + 1,
      id: appointment.id,
      label: `${formatDateTime(appointment.startsAt, this.clinic.timezone)} (${appointment.reason})`,
    }));
  }

  private offeredAppointments(userId: number, flow: Flow | null, nowMs: number): Appointment[] {
    const ids = flow?.offeredAppointments ?? [];
    const result: Appointment[] = [];
    for (const id of ids) {
      const appointment = getAppointment(this.db, id);
      if (
        appointment &&
        appointment.userId === userId &&
        appointment.status === 'booked' &&
        appointment.startsAt > nowMs
      ) {
        result.push(appointment);
      }
    }
    return result;
  }

  private clearFlow(userId: number, nowMs: number): void {
    saveConversation(this.db, userId, { flow: null }, nowMs);
  }

  private saveFlow(userId: number, flow: Flow | null, nowMs: number): void {
    saveConversation(this.db, userId, { flow }, nowMs);
  }

  private appointmentLines(appointments: Appointment[]): string {
    return appointments
      .map((appointment, index) => `${index + 1}. ${formatDateTime(appointment.startsAt, this.clinic.timezone)} (${appointment.reason})`)
      .join('\n');
  }

  private slotLines(slots: number[]): string {
    return slots.map((ms, index) => `${index + 1}. ${formatSlot(ms, this.clinic.timezone)}`).join('\n');
  }

  private slotPrompt(language: Language, prefix: string, slots: number[]): string {
    return `${prefix}\n${this.slotLines(slots)}\n\n${render(language, 'chooseSlotPrompt')}`;
  }

  // ---------------------------------------------------------------------------
  // Slot search. Only schedule-aligned, future, unbooked slots are ever shown.
  // ---------------------------------------------------------------------------

  private freeSlotsForDate(date: string, nowMs: number): number[] {
    const dayStart = localToUtcMs(date, '00:00', this.clinic.timezone);
    const nextDate = addDays(date, 1, this.clinic.timezone);
    const dayEnd = localToUtcMs(nextDate, '00:00', this.clinic.timezone);
    if (dayStart === null || dayEnd === null) return [];
    const booked = listBookedStartTimes(this.db, dayStart, dayEnd);
    return theoreticalSlotsForDate(date, this.clinic).filter((ms) => ms > nowMs && !booked.has(ms));
  }

  private isSlotBooked(ms: number): boolean {
    return this.db
      .prepare(`SELECT 1 AS found FROM appointments WHERE starts_at = ? AND status = 'booked' LIMIT 1`)
      .get(ms) !== undefined;
  }

  private findNextFreeSlots(startDate: string, nowMs: number, limit: number): number[] {
    const endDate = addDays(startDate, 13, this.clinic.timezone);
    const rangeStart = localToUtcMs(startDate, '00:00', this.clinic.timezone);
    const rangeEnd = localToUtcMs(addDays(endDate, 1, this.clinic.timezone), '00:00', this.clinic.timezone);
    if (rangeStart === null || rangeEnd === null) return [];
    const booked = listBookedStartTimes(this.db, rangeStart, rangeEnd);
    const found: number[] = [];
    for (let offset = 0; offset < 14 && found.length < limit; offset += 1) {
      const date = addDays(startDate, offset, this.clinic.timezone);
      for (const ms of theoreticalSlotsForDate(date, this.clinic)) {
        if (ms > nowMs && !booked.has(ms)) {
          found.push(ms);
          if (found.length >= limit) break;
        }
      }
    }
    return found;
  }

  private offerOnDateOrLater(
    userId: number,
    flow: Flow,
    language: Language,
    date: string | undefined,
    nowMs: number,
    kind: 'unavailable' | 'noSlotsOnDate' | 'conflict',
  ): HandleResult {
    const today = clinicToday(nowMs, this.clinic.timezone);
    const searchDate = date && date >= today ? date : today;
    const sameDay = date ? this.freeSlotsForDate(searchDate, nowMs) : [];

    if (sameDay.length > 0) {
      flow.step = 'collect';
      delete flow.date;
      delete flow.time;
      flow.offeredSlots = sameDay.map((ms) => new Date(ms).toISOString());
      this.saveFlow(userId, flow, nowMs);
      const prefix = render(language, kind === 'conflict' ? this.conflictKey(flow) : 'slotUnavailable');
      return { replies: [this.slotPrompt(language, prefix, sameDay)] };
    }

    const start = date ? addDays(searchDate, 1, this.clinic.timezone) : today;
    const later = this.findNextFreeSlots(start, nowMs, 6);
    flow.step = 'collect';
    delete flow.date;
    delete flow.time;
    if (later.length === 0) {
      delete flow.offeredSlots;
      this.saveFlow(userId, flow, nowMs);
      return { replies: [render(language, 'noSlotsAvailable')] };
    }
    flow.offeredSlots = later.map((ms) => new Date(ms).toISOString());
    this.saveFlow(userId, flow, nowMs);
    const prefix =
      kind === 'conflict'
        ? render(language, this.conflictKey(flow))
        : render(language, 'noSlotsForDate', { date: formatDateLabel(searchDate, this.clinic.timezone) });
    return { replies: [this.slotPrompt(language, prefix, later)] };
  }

  private conflictKey(flow: Flow): string {
    return flow.action === 'reschedule' ? 'rescheduleConflict' : 'bookingConflict';
  }

  // ---------------------------------------------------------------------------
  // Reminder / confirmation text
  // ---------------------------------------------------------------------------

  private buildConfirmation(flow: Flow, language: Language, nowMs: number): string | null {
    const tz = this.clinic.timezone;
    if (flow.action === 'book') {
      if (!flow.name || !flow.reason || !flow.date || !flow.time) return null;
      const ms = localToUtcMs(flow.date, flow.time, tz);
      if (ms === null) return null;
      return render(language, 'confirmBooking', {
        name: flow.name,
        reason: flow.reason,
        datetime: formatDateTime(ms, tz),
      });
    }

    const target = flow.targetAppointmentId ? getAppointment(this.db, flow.targetAppointmentId) : null;
    if (!target || target.status !== 'booked') return null;

    if (flow.action === 'reschedule') {
      if (!flow.date || !flow.time) return null;
      const ms = localToUtcMs(flow.date, flow.time, tz);
      if (ms === null) return null;
      return render(language, 'confirmReschedule', {
        name: target.patientName,
        reason: target.reason,
        datetime: formatDateTime(ms, tz),
        oldDatetime: formatDateTime(target.startsAt, tz),
      });
    }

    return render(language, 'confirmCancel', {
      name: target.patientName,
      reason: target.reason,
      datetime: formatDateTime(target.startsAt, tz),
    });
  }

  private reminderForCollect(flow: Flow, language: Language): string {
    const tz = this.clinic.timezone;
    if (flow.offeredAppointments?.length && !flow.targetAppointmentId) {
      return render(language, 'chooseAppointment');
    }
    if (flow.offeredSlots?.length) return render(language, 'chooseSlotPrompt');
    if (flow.action === 'book') {
      if (!flow.name) return render(language, 'askName');
      if (!flow.reason) return render(language, 'askReason', { name: flow.name });
    }
    if (flow.date && !flow.time) {
      return render(language, 'askTimeForDate', {
        date: formatDateLabel(flow.date, tz),
        hoursShort: this.clinic.hours.shortText[language],
      });
    }
    if (!flow.date && flow.time) {
      return render(language, 'askDateForTime', {
        time: formatTimeLabel(flow.time),
        hoursShort: this.clinic.hours.shortText[language],
      });
    }
    if (flow.action === 'reschedule' && flow.targetAppointmentId) {
      const target = getAppointment(this.db, flow.targetAppointmentId);
      return render(language, 'askNewDateTime', {
        datetime: target ? formatDateTime(target.startsAt, tz) : '',
      });
    }
    return render(language, 'askDateTime', { hoursShort: this.clinic.hours.shortText[language] });
  }

  // ---------------------------------------------------------------------------
  // Start of a new intent (no active flow)
  // ---------------------------------------------------------------------------

  private async startIntent(
    user: User,
    conv: Conversation,
    ai: AiAnalysis,
    text: string,
    nowMs: number,
  ): Promise<HandleResult> {
    const language = conv.language;
    const tz = this.clinic.timezone;

    if (ai.intent === 'book') {
      const flow: Flow = {
        action: 'book',
        step: 'collect',
        name: ai.name ?? undefined,
        reason: ai.reason ?? undefined,
        date: ai.date ?? undefined,
        time: ai.time ?? undefined,
      };
      this.saveFlow(user.id, flow, nowMs);
      return this.continueCollect(user, conv, flow, ai, text, nowMs, { skipIntentRouting: true });
    }

    if (ai.intent === 'reschedule') {
      const upcoming = listUpcomingAppointments(this.db, user.id, nowMs);
      if (upcoming.length === 0) return { replies: [render(language, 'noUpcomingReschedule')] };

      const flow: Flow = { action: 'reschedule', step: 'collect' };
      if (upcoming.length === 1) {
        const target = upcoming[0];
        flow.targetAppointmentId = target.id;
        flow.name = target.patientName;
        flow.reason = target.reason;
        // Date/time in a reschedule request refer to the NEW preferred time.
        if (ai.date) flow.date = ai.date;
        if (ai.time) flow.time = ai.time;
        this.saveFlow(user.id, flow, nowMs);
        return this.continueCollect(user, conv, flow, ai, text, nowMs, { skipIntentRouting: true });
      }

      flow.offeredAppointments = upcoming.map((appointment) => appointment.id);
      this.saveFlow(user.id, flow, nowMs);
      return {
        replies: [`${render(language, 'chooseAppointment')}\n${this.appointmentLines(upcoming)}`],
      };
    }

    if (ai.intent === 'cancel') {
      const upcoming = listUpcomingAppointments(this.db, user.id, nowMs);
      if (upcoming.length === 0) return { replies: [render(language, 'noUpcomingCancel')] };

      const flow: Flow = { action: 'cancel', step: 'collect' };
      if (upcoming.length === 1) {
        const target = upcoming[0];
        flow.targetAppointmentId = target.id;
        flow.name = target.patientName;
        flow.reason = target.reason;
        flow.step = 'confirm';
        this.saveFlow(user.id, flow, nowMs);
        const confirmation = this.buildConfirmation(flow, language, nowMs);
        if (!confirmation) {
          this.clearFlow(user.id, nowMs);
          return { replies: [render(language, 'noUpcomingCancel')] };
        }
        return { replies: [confirmation] };
      }

      flow.offeredAppointments = upcoming.map((appointment) => appointment.id);
      this.saveFlow(user.id, flow, nowMs);
      return {
        replies: [`${render(language, 'chooseAppointment')}\n${this.appointmentLines(upcoming)}`],
      };
    }

    if (ai.intent === 'faq') {
      const answer = this.faqAnswer(language, ai.faq_topic ?? 'other');
      if (answer) return { replies: [answer] };
      return { replies: [render(language, 'handoverUnsure')], handover: { reason: 'uncertain' } };
    }

    if (ai.intent === 'greeting' || ai.intent === 'confirm' || ai.intent === 'deny' || ai.intent === 'provide_info') {
      return {
        replies: [
          render(language, 'help', {
            clinic: this.clinic.name,
            hoursShort: this.clinic.hours.shortText[language],
          }),
        ],
      };
    }

    return { replies: [render(language, 'handoverUnsure')], handover: { reason: 'uncertain' } };
  }

  private faqAnswer(language: Language, topic: FaqTopic): string | null {
    const clinic = this.clinic;
    switch (topic) {
      case 'hours':
        return render(language, 'faqHours', { hours: clinic.hours.text[language] });
      case 'address':
        return render(language, 'faqAddress', { address: clinic.address });
      case 'doctors':
        return render(language, 'faqDoctors', {
          doctors: clinic.doctors.map((doctor) => `${doctor.name} (${doctor.specialty})`).join(', '),
        });
      case 'services':
        return render(language, 'faqServices', {
          services: clinic.services.map((service) => service.name).join(', '),
        });
      case 'prices':
        return render(language, 'faqPrices', {
          prices: clinic.services
            .map((service) => `${service.name}: PKR ${service.pricePkr.toLocaleString('en-US')}`)
            .join(', '),
        });
      case 'appointment_length':
        return render(language, 'faqDuration', { minutes: clinic.appointmentMinutes });
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Flow continuation
  // ---------------------------------------------------------------------------

  private async continueFlow(
    user: User,
    conv: Conversation,
    flow: Flow,
    ai: AiAnalysis,
    text: string,
    nowMs: number,
  ): Promise<HandleResult> {
    if (flow.step === 'confirm') {
      return this.handleConfirm(user, conv, flow, ai, text, nowMs);
    }
    return this.continueCollect(user, conv, flow, ai, text, nowMs);
  }

  private async switchIntent(
    user: User,
    conv: Conversation,
    ai: AiAnalysis,
    text: string,
    nowMs: number,
  ): Promise<HandleResult> {
    this.clearFlow(user.id, nowMs);
    return this.startIntent(user, conv, { ...ai, needs_handover: false }, text, nowMs);
  }

  private abortFlow(userId: number, language: Language, nowMs: number): HandleResult {
    this.clearFlow(userId, nowMs);
    return { replies: [render(language, 'abortFlow')] };
  }

  private async continueCollect(
    user: User,
    conv: Conversation,
    flow: Flow,
    ai: AiAnalysis,
    text: string,
    nowMs: number,
    options: { skipIntentRouting?: boolean } = {},
  ): Promise<HandleResult> {
    const language = conv.language;
    const tz = this.clinic.timezone;

    // ---- Awaiting a choice between several upcoming appointments -----------
    if (flow.offeredAppointments && flow.offeredAppointments.length > 0 && !flow.targetAppointmentId) {
      const offered = this.offeredAppointments(user.id, flow, nowMs);
      if (offered.length === 0) {
        this.clearFlow(user.id, nowMs);
        return {
          replies: [render(language, flow.action === 'cancel' ? 'noUpcomingCancel' : 'noUpcomingReschedule')],
        };
      }

      const choice = ai.appointment_choice ?? numericChoice(text);
      if (!options.skipIntentRouting) {
        // "No, the second one" is a correction, not an abort.
        if (ai.intent === 'deny' && choice === null) return this.abortFlow(user.id, language, nowMs);
        if (['book', 'reschedule', 'cancel'].includes(ai.intent) && ai.intent !== flow.action) {
          return this.switchIntent(user, conv, ai, text, nowMs);
        }
        if (ai.intent === 'faq') {
          const answer = this.faqAnswer(language, ai.faq_topic ?? 'other');
          if (answer) {
            return { replies: [`${answer}\n\n${render(language, 'chooseAppointment')}\n${this.appointmentLines(offered)}`] };
          }
        }
      }

      if (choice === null || choice < 1 || choice > offered.length) {
        return {
          replies: [
            `${render(language, 'chooseAppointmentInvalid', { count: offered.length })}\n${this.appointmentLines(offered)}`,
          ],
        };
      }

      const selected = offered[choice - 1];
      flow.targetAppointmentId = selected.id;
      flow.name = selected.patientName;
      flow.reason = selected.reason;
      delete flow.offeredAppointments;
      if (flow.action === 'cancel') {
        flow.step = 'confirm';
        this.saveFlow(user.id, flow, nowMs);
        const confirmation = this.buildConfirmation(flow, language, nowMs);
        if (!confirmation) {
          this.clearFlow(user.id, nowMs);
          return { replies: [render(language, 'noUpcomingCancel')] };
        }
        return { replies: [confirmation] };
      }
      flow.step = 'collect';
      // Fall through: if the same message also contained a new date/time, use it.
    }

    // Cancel flows never collect a date/time; if we reach here, make sure the
    // target is confirmed.
    if (flow.action === 'cancel') {
      if (flow.targetAppointmentId) {
        flow.step = 'confirm';
        this.saveFlow(user.id, flow, nowMs);
        const confirmation = this.buildConfirmation(flow, language, nowMs);
        if (confirmation) return { replies: [confirmation] };
      }
      this.clearFlow(user.id, nowMs);
      return { replies: [render(language, 'noUpcomingCancel')] };
    }

    // ---- Intent routing while collecting fields ----------------------------
    if (!options.skipIntentRouting) {
      const hasNewChoice =
        Boolean(ai.date || ai.time || ai.selected_slot || ai.name || ai.reason) ||
        (Boolean(flow.offeredSlots?.length) && numericChoice(text) !== null);
      // "No, my name is Ali" or "no, the 4pm one" corrects details; it is not an abort.
      if (ai.intent === 'deny' && !hasNewChoice) return this.abortFlow(user.id, language, nowMs);
      if (['book', 'reschedule', 'cancel'].includes(ai.intent) && ai.intent !== flow.action) {
        return this.switchIntent(user, conv, ai, text, nowMs);
      }
      if (ai.intent === 'faq' && !hasNewChoice) {
        const answer = this.faqAnswer(language, ai.faq_topic ?? 'other');
        if (answer) return { replies: [`${answer}\n\n${this.reminderForCollect(flow, language)}`] };
      }
    }

    // ---- Apply extracted booking fields ------------------------------------
    if (flow.action === 'book') {
      if (ai.name) flow.name = ai.name;
      if (ai.reason) flow.reason = ai.reason;
    }

    const suppliedNewDateTime = Boolean(ai.date || ai.time);
    if (ai.date) flow.date = ai.date;
    if (ai.time) flow.time = ai.time;
    if (suppliedNewDateTime) delete flow.offeredSlots;

    // ---- Pick a slot from the offered list ---------------------------------
    if (flow.offeredSlots && flow.offeredSlots.length > 0 && !suppliedNewDateTime) {
      const choice = ai.selected_slot ?? numericChoice(text);
      if (choice === null) {
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'chooseFromList')] };
      }
      const iso = flow.offeredSlots[choice - 1];
      if (!iso) {
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'chooseFromList')] };
      }
      const ms = Date.parse(iso);
      if (
        !Number.isFinite(ms) ||
        ms <= nowMs ||
        !isValidSlotInstant(ms, this.clinic) ||
        this.isSlotBooked(ms)
      ) {
        const date = Number.isFinite(ms) ? localParts(ms, tz).date : undefined;
        return this.offerOnDateOrLater(user.id, flow, language, date, nowMs, 'conflict');
      }
      const parts = localParts(ms, tz);
      flow.date = parts.date;
      flow.time = parts.time;
      delete flow.offeredSlots;
    }

    // ---- Ask for whatever is still missing ---------------------------------
    if (flow.action === 'book') {
      if (!flow.name) {
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'askName')] };
      }
      if (!flow.reason) {
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'askReason', { name: flow.name })] };
      }
    }

    if (flow.date && !flow.time) {
      this.saveFlow(user.id, flow, nowMs);
      return {
        replies: [
          render(language, 'askTimeForDate', {
            date: formatDateLabel(flow.date, tz),
            hoursShort: this.clinic.hours.shortText[language],
          }),
        ],
      };
    }
    if (!flow.date && flow.time) {
      this.saveFlow(user.id, flow, nowMs);
      return {
        replies: [
          render(language, 'askDateForTime', {
            time: formatTimeLabel(flow.time),
            hoursShort: this.clinic.hours.shortText[language],
          }),
        ],
      };
    }
    if (!flow.date && !flow.time) {
      this.saveFlow(user.id, flow, nowMs);
      if (flow.offeredSlots && flow.offeredSlots.length > 0) {
        return { replies: [render(language, 'chooseFromList')] };
      }
      if (flow.action === 'reschedule' && flow.targetAppointmentId) {
        const target = getAppointment(this.db, flow.targetAppointmentId);
        if (!target || target.status !== 'booked' || target.startsAt <= nowMs) {
          this.clearFlow(user.id, nowMs);
          return { replies: [render(language, 'noUpcomingReschedule')] };
        }
        return { replies: [render(language, 'askNewDateTime', { datetime: formatDateTime(target.startsAt, tz) })] };
      }
      return {
        replies: [render(language, 'askDateTime', { hoursShort: this.clinic.hours.shortText[language] })],
      };
    }

    // ---- Validate the requested slot ---------------------------------------
    const requestedDate = flow.date!;
    const requestedTime = flow.time!;
    const requestedMs = localToUtcMs(requestedDate, requestedTime, tz);
    if (requestedMs === null) {
      delete flow.date;
      delete flow.time;
      this.saveFlow(user.id, flow, nowMs);
      return { replies: [render(language, 'invalidDateTime')] };
    }
    if (requestedMs <= nowMs) {
      delete flow.date;
      delete flow.time;
      this.saveFlow(user.id, flow, nowMs);
      return { replies: [render(language, 'pastDateTime')] };
    }
    if (flow.action === 'reschedule' && flow.targetAppointmentId) {
      const target = getAppointment(this.db, flow.targetAppointmentId);
      if (!target || target.status !== 'booked' || target.startsAt <= nowMs) {
        this.clearFlow(user.id, nowMs);
        return { replies: [render(language, 'noUpcomingReschedule')] };
      }
      if (target.startsAt === requestedMs) {
        delete flow.date;
        delete flow.time;
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'sameTime')] };
      }
    }

    const unavailable =
      !isValidSlotInstant(requestedMs, this.clinic) || this.isSlotBooked(requestedMs);
    if (unavailable) {
      const sameDay = this.freeSlotsForDate(requestedDate, nowMs);
      return this.offerOnDateOrLater(
        user.id,
        flow,
        language,
        requestedDate,
        nowMs,
        sameDay.length > 0 ? 'unavailable' : 'noSlotsOnDate',
      );
    }

    // ---- Everything is valid: show the summary and wait for explicit YES ---
    flow.step = 'confirm';
    delete flow.offeredSlots;
    this.saveFlow(user.id, flow, nowMs);
    const confirmation = this.buildConfirmation(flow, language, nowMs);
    if (!confirmation) {
      this.clearFlow(user.id, nowMs);
      return {
        replies: [render(language, flow.action === 'reschedule' ? 'noUpcomingReschedule' : 'fallbackHelp')],
      };
    }
    return { replies: [confirmation] };
  }

  private isAffirmative(flow: Flow, text: string): boolean {
    const normalized = normalizeShortReply(text);
    if (YES_REPLIES.has(normalized)) return true;
    if (flow.action === 'book' && BOOK_YES_PHRASES.has(normalized)) return true;
    if (flow.action === 'cancel' && CANCEL_CONFIRM_PHRASES.has(normalized)) return true;
    return false;
  }

  private isNegative(flow: Flow, text: string): boolean {
    const normalized = normalizeShortReply(text);
    if (NO_REPLIES.has(normalized)) return true;
    if (flow.action !== 'cancel' && ABORT_PHRASES.has(normalized)) return true;
    return false;
  }

  private async handleConfirm(
    user: User,
    conv: Conversation,
    flow: Flow,
    ai: AiAnalysis,
    text: string,
    nowMs: number,
  ): Promise<HandleResult> {
    const language = conv.language;
    const tz = this.clinic.timezone;

    // ---- A change to the details always forces a fresh confirmation --------
    let fieldsChanged = false;
    if (flow.action === 'book') {
      if (ai.name && ai.name !== flow.name) {
        flow.name = ai.name;
        fieldsChanged = true;
      }
      if (ai.reason && ai.reason !== flow.reason) {
        flow.reason = ai.reason;
        fieldsChanged = true;
      }
    }
    if (flow.action !== 'cancel' && (ai.date || ai.time)) {
      if (ai.date) flow.date = ai.date;
      if (ai.time) flow.time = ai.time;
      delete flow.offeredSlots;
      flow.step = 'collect';
      fieldsChanged = true;
      this.saveFlow(user.id, flow, nowMs);
      return this.continueCollect(user, conv, flow, ai, text, nowMs, { skipIntentRouting: true });
    }
    if (fieldsChanged) {
      this.saveFlow(user.id, flow, nowMs);
      const updated = this.buildConfirmation(flow, language, nowMs);
      if (!updated) {
        this.clearFlow(user.id, nowMs);
        return { replies: [render(language, 'fallbackHelp')] };
      }
      return { replies: [updated] };
    }

    // ---- Only a clear affirmative executes the action ----------------------
    const affirmative = this.isAffirmative(flow, text) || ai.intent === 'confirm';
    const negative = this.isNegative(flow, text) || ai.intent === 'deny';

    if (negative && !affirmative) {
      this.clearFlow(user.id, nowMs);
      const key =
        flow.action === 'book' ? 'nothingBooked' : flow.action === 'reschedule' ? 'keptAppointment' : 'keptAppointment';
      return { replies: [render(language, key)] };
    }

    if (affirmative && !negative) {
      return this.executeConfirmedAction(user, flow, language, nowMs);
    }

    // ---- A completely different request during confirmation ----------------
    if (['book', 'reschedule', 'cancel'].includes(ai.intent) && ai.intent !== flow.action) {
      return this.switchIntent(user, conv, ai, text, nowMs);
    }

    // ---- Anything else: answer a covered FAQ if asked, then repeat summary -
    if (ai.intent === 'faq') {
      const answer = this.faqAnswer(language, ai.faq_topic ?? 'other');
      if (answer) {
        const confirmation = this.buildConfirmation(flow, language, nowMs);
        if (confirmation) return { replies: [`${answer}\n\n${confirmation}`] };
      }
    }

    const confirmation = this.buildConfirmation(flow, language, nowMs);
    if (!confirmation) {
      this.clearFlow(user.id, nowMs);
      return { replies: [render(language, 'fallbackHelp')] };
    }
    return { replies: [confirmation] };
  }

  private executeConfirmedAction(
    user: User,
    flow: Flow,
    language: Language,
    nowMs: number,
  ): HandleResult {
    const tz = this.clinic.timezone;
    const durationMs = this.clinic.appointmentMinutes * 60_000;

    if (flow.action === 'book') {
      if (!flow.name || !flow.reason || !flow.date || !flow.time) {
        this.clearFlow(user.id, nowMs);
        return { replies: [render(language, 'fallbackHelp')] };
      }
      const startsAt = localToUtcMs(flow.date, flow.time, tz);
      if (startsAt === null) {
        delete flow.date;
        delete flow.time;
        flow.step = 'collect';
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'invalidDateTime')] };
      }
      if (startsAt <= nowMs) {
        delete flow.date;
        delete flow.time;
        flow.step = 'collect';
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'pastDateTime')] };
      }
      if (!isValidSlotInstant(startsAt, this.clinic)) {
        return this.offerOnDateOrLater(user.id, flow, language, flow.date, nowMs, 'unavailable');
      }
      try {
        createAppointment(
          this.db,
          {
            userId: user.id,
            patientName: flow.name,
            reason: flow.reason,
            startsAt,
            endsAt: startsAt + durationMs,
          },
          nowMs,
        );
      } catch (error) {
        if (error instanceof SlotTakenError) {
          return this.offerOnDateOrLater(user.id, flow, language, flow.date, nowMs, 'conflict');
        }
        throw error;
      }
      this.clearFlow(user.id, nowMs);
      return {
        replies: [
          render(language, 'booked', {
            name: flow.name,
            reason: flow.reason,
            datetime: formatDateTime(startsAt, tz),
          }),
        ],
      };
    }

    if (!flow.targetAppointmentId) {
      this.clearFlow(user.id, nowMs);
      return { replies: [render(language, flow.action === 'cancel' ? 'noUpcomingCancel' : 'noUpcomingReschedule')] };
    }
    const target = getAppointment(this.db, flow.targetAppointmentId);
    if (!target || target.userId !== user.id || target.status !== 'booked') {
      this.clearFlow(user.id, nowMs);
      return { replies: [render(language, flow.action === 'cancel' ? 'noUpcomingCancel' : 'noUpcomingReschedule')] };
    }

    if (flow.action === 'reschedule') {
      if (!flow.date || !flow.time) {
        flow.step = 'collect';
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'askNewDateTime', { datetime: formatDateTime(target.startsAt, tz) })] };
      }
      const newStart = localToUtcMs(flow.date, flow.time, tz);
      if (newStart === null) {
        delete flow.date;
        delete flow.time;
        flow.step = 'collect';
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'invalidDateTime')] };
      }
      if (newStart <= nowMs) {
        delete flow.date;
        delete flow.time;
        flow.step = 'collect';
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'pastDateTime')] };
      }
      if (newStart === target.startsAt) {
        delete flow.date;
        delete flow.time;
        flow.step = 'collect';
        this.saveFlow(user.id, flow, nowMs);
        return { replies: [render(language, 'sameTime')] };
      }
      try {
        rescheduleAppointment(this.db, target.id, newStart, newStart + durationMs, nowMs);
      } catch (error) {
        if (error instanceof SlotTakenError) {
          return this.offerOnDateOrLater(user.id, flow, language, flow.date, nowMs, 'conflict');
        }
        if (error instanceof AppointmentNotActiveError) {
          this.clearFlow(user.id, nowMs);
          return { replies: [render(language, 'noUpcomingReschedule')] };
        }
        throw error;
      }
      this.clearFlow(user.id, nowMs);
      return {
        replies: [
          render(language, 'rescheduled', {
            name: target.patientName,
            reason: target.reason,
            datetime: formatDateTime(newStart, tz),
          }),
        ],
      };
    }

    // Cancel
    try {
      cancelAppointment(this.db, target.id, nowMs);
    } catch (error) {
      if (error instanceof AppointmentNotActiveError) {
        this.clearFlow(user.id, nowMs);
        return { replies: [render(language, 'noUpcomingCancel')] };
      }
      throw error;
    }
    this.clearFlow(user.id, nowMs);
    return { replies: [render(language, 'cancelled')] };
  }
}
