import { createHash } from 'node:crypto';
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
  listPatientNames,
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
  isIsoDate,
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
  FlowAction,
  HandleResult,
  InteractiveMessage,
  Language,
  ListRow,
  Question,
  ReplyButton,
  User,
} from './types';
import { INTERACTIVE_LIMITS } from './whatsapp';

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
  'no keep it',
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

const BOOK_YES_PHRASES = new Set(['book it', 'book it please', 'please book it', 'book', 'yes book it']);
const ABORT_PHRASES = new Set(['cancel', 'cancel it', 'cancel this', 'cancel booking', 'cancel appointment', 'cancel this request']);
const CANCEL_CONFIRM_PHRASES = new Set([
  'cancel',
  'cancel it',
  'cancel appointment',
  'cancel my appointment',
  'yes cancel',
  'yes cancel it',
  'cancel kar dein',
  'cancel kar do',
  'کینسل کر دیں',
  'کینسل کر دو',
]);

const BACK_PHRASES = new Set([
  '0', 'back', 'go back', 'previous', 'previous menu', 'wapas', 'peeche', 'peechay', 'واپس', 'پیچھے',
]);
const MENU_PHRASES = new Set(['menu', 'main menu', 'start over', 'مینو', 'مین مینو']);

const CONTINUE_PHRASES = new Set(['keep going', 'continue', 'carry on', 'jari rakhein', 'جاری رکھیں']);

/** WhatsApp allows ten list rows. "Back" always takes one, "More options" another when needed. */
const LIST_ROOM = INTERACTIVE_LIMITS.rows - 1;
const LIST_PAGE_SIZE = LIST_ROOM - 1;

/** The questions of each request, in order. "Back" walks this in reverse. */
const STEPS: Record<FlowAction, Question[]> = {
  book: ['name', 'service', 'date', 'time', 'reason', 'confirm'],
  reschedule: ['appointment', 'date', 'time', 'confirm'],
  cancel: ['appointment', 'confirm'],
};

const INFO_TOPICS: Array<{ topic: FaqTopic; label: string }> = [
  { topic: 'hours', label: 'infoHours' },
  { topic: 'prices', label: 'infoPrices' },
  { topic: 'services', label: 'infoServices' },
  { topic: 'doctors', label: 'infoDoctors' },
  { topic: 'address', label: 'infoAddress' },
  { topic: 'appointment_length', label: 'infoDuration' },
];

/** Suggested patient names: the WhatsApp profile name plus earlier bookings. */
const MAX_NAME_SUGGESTIONS = 5;

/** How many days ahead the date list looks for free slots. */
const DATE_LIST_DAYS = 30;

/** Offer a human once this many messages in a row were not understood. */
const FAILURES_BEFORE_HUMAN_OFFER = 2;

/** How far ahead to look when the requested day has nothing free. */
const SEARCH_DAYS = 14;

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
  return value >= 1 ? value : null;
}

function formatTimeLabel(time: string): string {
  const dt = DateTime.fromFormat(time, 'HH:mm', { zone: 'utc' });
  return dt.isValid ? dt.setLocale('en-GB').toFormat('h:mm a') : time;
}

/** The half-open range of items shown on one page of a list message. */
function pageRange(total: number, page: number): { start: number; end: number; hasMore: boolean } {
  const lastPage = total <= LIST_ROOM ? 0 : Math.ceil((total - 1) / LIST_PAGE_SIZE) - 1;
  const start = Math.min(Math.max(page, 0), lastPage) * LIST_PAGE_SIZE;
  const hasMore = total - start > LIST_ROOM;
  return { start, end: hasMore ? start + LIST_PAGE_SIZE : total, hasMore };
}

/**
 * Accepts a name only if the customer actually wrote it. This stops a model's
 * invented name, or a question typed in place of a name, from being saved.
 */
function nameFromMessage(name: string | null, text: string): string | null {
  if (!name || /[\d?؟]/.test(name)) return null;
  const words = (value: string) => value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [];
  const written = new Set(words(text));
  const wanted = words(name);
  return wanted.length > 0 && wanted.every((word) => written.has(word)) ? name : null;
}

/** Builds an option ID from configured text, so IDs survive a reordered config. */
function textOptionId(kind: 'service' | 'reason', text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .slice(0, 150);
  return `${kind}:${slug}`;
}

function nameOptionId(name: string): string {
  return `name:${createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 12)}`;
}

/**
 * Ties a confirm button to the exact details in its summary, so tapping "Yes"
 * on an older summary can never confirm details that have since changed.
 */
function summaryToken(flow: Flow): string {
  const details = [
    flow.action,
    flow.targetAppointmentId,
    flow.name,
    flow.service,
    flow.reason,
    flow.date,
    flow.time,
  ];
  return createHash('sha256').update(JSON.stringify(details)).digest('hex').slice(0, 12);
}

type MenuName = 'menu' | 'my_appointments' | 'info';

function optionsOf(message: InteractiveMessage | null): ReplyButton[] {
  if (!message) return [];
  return message.type === 'list' ? message.rows : message.buttons;
}

/** Facts about the message being handled that every step needs. */
interface Turn {
  userId: number;
  language: Language;
  nowMs: number;
  /** Messages in a row, before this one, that were not understood. */
  priorFailures: number;
}

interface AdvanceOptions {
  /** Text placed above the next question. */
  prefix?: string;
  /** The chosen slot was offered as free, so explain that it was just taken. */
  conflict?: boolean;
  /** Page of the current list to show. */
  page?: number;
  /** Ask this question even if another one comes first. */
  ask?: Question;
  /** Ask the customer to type the answer instead of showing the list. */
  typing?: boolean;
}

/** One choice in a list: how it looks when tapped and when read as text. */
interface ListOption {
  id: string;
  title: string;
  description?: string;
  line: string;
}

interface FieldUpdate {
  /** The message supplied a usable value, even if it repeats what we had. */
  understood: boolean;
  /** At least one saved value is now different. */
  changed: boolean;
  /** The time came from the list we offered. */
  pickedOfferedSlot: boolean;
}

export interface EngineDeps {
  db: Db;
  ai: AiClient;
  clinic: Clinic;
  logger?: Logger;
}

/**
 * Hybrid conversation engine. Taps are handled by option ID, and so is typing an
 * option's number or title. Other messages go through the analyzer, which only
 * fills fields. Everything that matters (what to ask next, dates, free slots,
 * saving) is decided here in code.
 */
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

  /** Media and other unreadable messages get a short prompt and never reach the AI. */
  handleUnsupported(user: User, nowMs: number): HandleResult {
    const conv = getConversation(this.db, user.id, nowMs);
    if (conv.mode === 'human') return { replies: [] };
    return { replies: [render(conv.language, 'unsupported')] };
  }

  // ---------------------------------------------------------------------------
  // Typed messages
  // ---------------------------------------------------------------------------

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

    // Typing an option's number or title, "back" or "menu" is the same as tapping it.
    const optionId = this.typedOption(user.id, conv, text, nowMs);
    if (optionId) {
      if (/[\u0600-\u06FF]/.test(text)) saveConversation(this.db, user.id, { language: 'ur' }, nowMs);
      return this.handleTap(user, optionId, nowMs);
    }

    let ai: AiAnalysis;
    try {
      ai = await this.ai.analyze(this.buildAnalysisInput(conv, text, nowMs));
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

    const turn: Turn = { userId: user.id, language: ai.language, nowMs, priorFailures: conv.failedAttempts };
    const lastQuestion = conv.lastQuestion;
    // The count restarts here; notUnderstood() puts it back when it applies.
    conv = saveConversation(this.db, user.id, { language: ai.language, failedAttempts: 0 }, nowMs);

    if (ai.emergency) {
      return { replies: [render(turn.language, 'emergency')], handover: { reason: 'emergency' } };
    }

    // Not being sure is a failed attempt, not a reason to drop the chat on staff.
    const uncertain =
      ai.intent !== 'handover' &&
      (ai.handover_reason === 'uncertain' || (ai.needs_handover && !ai.handover_reason));
    if (!uncertain && (ai.intent === 'handover' || ai.needs_handover || ai.handover_reason)) {
      return this.handoverFromAnalysis(turn.language, ai);
    }

    if (lastQuestion === 'offer_human') {
      const reply = normalizeShortReply(text);
      const suppliesDetails = Boolean(ai.name || ai.service || ai.reason || ai.date || ai.time);
      if (YES_REPLIES.has(reply) || (ai.intent === 'confirm' && !suppliesDetails)) {
        return this.connectToHuman(turn.language);
      }
      if (NO_REPLIES.has(reply) || CONTINUE_PHRASES.has(reply) || (ai.intent === 'deny' && !suppliesDetails)) {
        return this.repeatQuestion(turn, conv.flow, 'carryOn');
      }
    }

    if (uncertain) return this.notUnderstood(turn, conv.flow);
    if (conv.flow) return this.continueFlow(turn, conv.flow, ai, text);
    return this.startIntent(turn, ai, text);
  }

  private handoverFromAnalysis(language: Language, ai: AiAnalysis): HandleResult {
    const reason = ai.handover_reason ?? 'human_requested';
    if (reason === 'emergency') {
      return { replies: [render(language, 'emergency')], handover: { reason } };
    }
    if (reason === 'medical_advice') {
      return { replies: [render(language, 'medicalHandover')], handover: { reason } };
    }
    if (reason === 'human_requested' || ai.intent === 'handover') return this.connectToHuman(language);
    return { replies: [render(language, 'handoverUnsure')], handover: { reason } };
  }

  private connectToHuman(language: Language): HandleResult {
    return { replies: [render(language, 'handoverRequest')], handover: { reason: 'human_requested' } };
  }

  private buildAnalysisInput(conv: Conversation, text: string, nowMs: number): AiAnalyzeInput {
    const flow = conv.flow;
    const tz = this.clinic.timezone;
    const appointments = (flow?.offeredAppointments ?? [])
      .map((id) => getAppointment(this.db, id))
      .filter((appointment) => appointment !== null);
    return {
      text,
      languageHint: conv.language,
      nowMs,
      clinic: this.clinic,
      flow,
      // While a human is on offer the booking question is still open underneath.
      lastQuestion: flow ? this.currentQuestion(flow) : conv.lastQuestion,
      offeredSlots: (flow?.offeredSlots ?? []).map((iso, index) => ({
        index: index + 1,
        iso,
        label: formatSlot(Date.parse(iso), tz),
      })),
      offeredAppointments: appointments.map((appointment, index) => ({
        index: index + 1,
        id: appointment.id,
        label: formatDateTime(appointment.startsAt, tz),
      })),
    };
  }

  /** Starts a request when none is in progress. */
  private startIntent(turn: Turn, ai: AiAnalysis, text: string): HandleResult {
    switch (ai.intent) {
      case 'book':
      case 'reschedule':
      case 'cancel':
        return this.startFlow(turn, ai.intent, ai, text);
      case 'faq': {
        const answer = this.faqAnswer(turn.language, ai.faq_topic);
        if (answer) return this.infoReply(turn, answer);
        return { replies: [render(turn.language, 'handoverUnsure')], handover: { reason: 'uncertain' } };
      }
      case 'greeting':
      case 'confirm':
      case 'deny':
      case 'provide_info':
        return { replies: [this.menu(turn)] };
      default:
        return this.notUnderstood(turn, null);
    }
  }

  private startFlow(turn: Turn, action: FlowAction, ai: AiAnalysis | null, text = ''): HandleResult {
    const flow: Flow = { action, step: 'collect' };
    if (action !== 'book') {
      const upcoming = listUpcomingAppointments(this.db, turn.userId, turn.nowMs);
      if (upcoming.length === 0) return this.noUpcoming(turn, action);
      if (upcoming.length === 1) this.setTarget(flow, upcoming[0]);
    }
    // In a reschedule request, date/time always mean the NEW preferred time.
    if (ai) this.applyFields(turn, flow, ai, text);
    return this.advance(turn, flow);
  }

  private noUpcoming(turn: Turn, action: FlowAction): HandleResult {
    return { replies: [this.menu(turn, action === 'cancel' ? 'noUpcomingCancel' : 'noUpcomingReschedule')] };
  }

  private setTarget(flow: Flow, appointment: Appointment): void {
    flow.targetAppointmentId = appointment.id;
    flow.name = appointment.patientName;
    flow.service = appointment.service ?? undefined;
    flow.reason = appointment.reason;
    delete flow.offeredAppointments;
  }

  private continueFlow(turn: Turn, flow: Flow, ai: AiAnalysis, text: string): HandleResult {
    const { language } = turn;
    const confirming = flow.step === 'confirm';
    const reply = normalizeShortReply(text);
    const update = this.applyFields(turn, flow, ai, text);
    const asksQuestion = ai.intent === 'faq';
    const answer = asksQuestion ? this.faqAnswer(language, ai.faq_topic) : null;
    const confirmsCancel = flow.action === 'cancel' && confirming && CANCEL_CONFIRM_PHRASES.has(reply);
    const plainYes =
      YES_REPLIES.has(reply) || (flow.action === 'book' && BOOK_YES_PHRASES.has(reply)) || confirmsCancel;

    // "No, make it 4pm" corrects a detail; a bare "no" or "cancel" stops the request.
    const saysNo =
      NO_REPLIES.has(reply) ||
      (flow.action !== 'cancel' && ABORT_PHRASES.has(reply)) ||
      (ai.intent === 'deny' && !plainYes);
    if (saysNo && !update.understood) {
      const key = !confirming ? 'abortFlow' : flow.action === 'book' ? 'nothingBooked' : 'keptAppointment';
      return this.finish(turn, render(language, key));
    }

    const wantsOther =
      (ai.intent === 'book' || ai.intent === 'reschedule' || ai.intent === 'cancel') && ai.intent !== flow.action;
    if (wantsOther && !confirmsCancel) {
      const hasBooking = listUpcomingAppointments(this.db, turn.userId, turn.nowMs).length > 0;
      // "Change the time" halfway through a new booking edits that booking,
      // unless the customer has a saved appointment and says "appointment".
      const editsDraft =
        flow.action === 'book' &&
        ai.intent === 'reschedule' &&
        !(hasBooking && /\bappointment|اپائنٹمنٹ/i.test(text));
      if (flow.action === 'book' && ai.intent === 'cancel' && !hasBooking) {
        return this.finish(turn, render(language, 'abortFlow'));
      }
      if (!editsDraft) return this.startIntent(turn, ai, text);
      if (!update.changed) delete flow.time;
      return this.advance(turn, flow, { conflict: update.pickedOfferedSlot });
    }

    // Any changed detail is shown again in full before it can be confirmed.
    if (update.changed) {
      const response = asksQuestion ? (answer ?? render(language, 'noAnswer')) : null;
      return this.withAnswer(response, this.advance(turn, flow, { conflict: update.pickedOfferedSlot }));
    }

    if (confirming && (plainYes || ai.intent === 'confirm')) return this.execute(turn, flow);

    if (asksQuestion) {
      if (answer) return this.withAnswer(answer, this.advance(turn, flow));
      return this.notUnderstood(turn, flow, 'noAnswer');
    }
    if (update.understood || ai.intent === 'greeting' || ai.intent === flow.action) return this.advance(turn, flow);
    return this.notUnderstood(turn, flow);
  }

  private withAnswer(answer: string | null, next: HandleResult): HandleResult {
    return answer ? { ...next, replies: [answer, ...next.replies] } : next;
  }

  /** First miss: ask again. Second miss in a row: offer a human, keeping the booking so far. */
  private notUnderstood(turn: Turn, flow: Flow | null, key = 'notUnderstood'): HandleResult {
    const failedAttempts = turn.priorFailures + 1;
    saveConversation(this.db, turn.userId, { failedAttempts }, turn.nowMs);
    if (failedAttempts < FAILURES_BEFORE_HUMAN_OFFER) {
      return flow ? this.repeatQuestion(turn, flow, key) : { replies: [this.menu(turn, 'fallbackHelp')] };
    }
    saveConversation(this.db, turn.userId, { lastQuestion: 'offer_human' }, turn.nowMs);
    return { replies: [this.humanOffer(turn.language)] };
  }

  private repeatQuestion(turn: Turn, flow: Flow | null, prefixKey: string): HandleResult {
    if (!flow) return { replies: [this.menu(turn)] };
    return this.advance(turn, flow, {
      prefix: render(turn.language, prefixKey),
      page: flow.listPage,
      typing: flow.typing,
    });
  }

  // ---------------------------------------------------------------------------
  // Taps: handled by option ID only, never by title and never by the AI
  // ---------------------------------------------------------------------------

  handleTap(user: User, optionId: string, nowMs: number): HandleResult {
    const conv = getConversation(this.db, user.id, nowMs);
    if (conv.mode === 'human') return { replies: [] };
    saveConversation(this.db, user.id, { failedAttempts: 0 }, nowMs);

    const turn: Turn = { userId: user.id, language: conv.language, nowMs, priorFailures: 0 };
    const flow = conv.flow;
    const [kind, value = '', extra = ''] = optionId.split(':');

    if (kind === 'human') {
      return value === 'yes' ? this.connectToHuman(turn.language) : this.repeatQuestion(turn, flow, 'carryOn');
    }
    if (kind === 'menu') {
      if (value === 'main') return { replies: [this.menu(turn)] };
      if (value === 'appointments') return { replies: [this.openMenu(turn, 'my_appointments')] };
      if (value === 'info') return { replies: [this.openMenu(turn, 'info')] };
      if (value === 'book' || value === 'reschedule' || value === 'cancel') {
        return flow?.action === value ? this.advance(turn, flow) : this.startFlow(turn, value, null);
      }
    }
    if (kind === 'info') {
      const answer = this.faqAnswer(turn.language, INFO_TOPICS.find(({ topic }) => topic === value)?.topic ?? null);
      if (answer) return flow ? this.withAnswer(answer, this.advance(turn, flow)) : this.infoReply(turn, answer);
    }

    if (flow) {
      const onScreen = value === this.currentQuestion(flow);
      if (kind === 'more' && onScreen) return this.advance(turn, flow, { ask: value, page: Number(extra) || 0 });
      if (kind === 'back' && onScreen && (extra === 'type') === Boolean(flow.typing)) return this.goBack(turn, flow);
      if ((kind === 'name' || kind === 'reason') && value === 'other' && flow.action === 'book') {
        // Forget the old answer, so the next message is read as the new one.
        delete flow[kind];
        return this.advance(turn, flow, { ask: kind, typing: true });
      }
      if (flow.step === 'confirm' && kind === 'confirm' && extra === summaryToken(flow)) {
        if (value === 'yes') return this.execute(turn, flow);
        return this.finish(turn, render(turn.language, flow.action === 'book' ? 'nothingBooked' : 'keptAppointment'));
      }
      if (this.applyOption(turn, flow, optionId)) return this.advance(turn, flow, { conflict: kind === 'slot' });
    }

    // An old button, or one that does not fit where the chat is now.
    return flow ? this.repeatQuestion(turn, flow, 'optionExpired') : { replies: [this.menu(turn, 'optionExpired')] };
  }

  /** Fills the field an option stands for. False when it does not apply here. */
  private applyOption(turn: Turn, flow: Flow, optionId: string): boolean {
    const [kind, value = ''] = optionId.split(':');
    if (kind === 'appointment' && flow.action !== 'book' && !flow.targetAppointmentId) {
      const target = listUpcomingAppointments(this.db, turn.userId, turn.nowMs).find(
        (entry) => String(entry.id) === value,
      );
      if (target) this.setTarget(flow, target);
      return target !== undefined;
    }
    if (flow.action === 'cancel') return false;

    if (kind === 'date' && isIsoDate(value)) {
      flow.date = value;
      return true;
    }
    if (kind === 'slot' && /^\d{1,15}$/.test(value)) {
      this.setSlot(flow, Number(value));
      return true;
    }
    if (flow.action !== 'book') return false;

    if (kind === 'name') {
      const name = this.knownNames(turn).find((entry) => nameOptionId(entry) === optionId);
      if (name) flow.name = name;
      return name !== undefined;
    }
    if (kind === 'service') {
      const service = this.clinic.services.find((entry) => textOptionId('service', entry.name) === optionId);
      if (service) flow.service = service.name;
      return service !== undefined;
    }
    if (kind === 'reason') {
      const reason = this.clinic.reasons?.find((entry) => textOptionId('reason', entry.en) === optionId);
      if (reason) flow.reason = reason[turn.language];
      return reason !== undefined;
    }
    return false;
  }

  /** The option a typed message refers to: its number, its title, "back" or "menu". */
  private typedOption(userId: number, conv: Conversation, text: string, nowMs: number): string | null {
    const reply = normalizeShortReply(text);
    if (MENU_PHRASES.has(reply)) return 'menu:main';

    const turn: Turn = { userId, language: conv.language, nowMs, priorFailures: 0 };
    const { flow, lastQuestion } = conv;
    const offeringHuman = lastQuestion === 'offer_human';
    let screen: InteractiveMessage | null = null;
    let numbered: string[] = [];
    if (offeringHuman) {
      screen = this.humanOffer(conv.language);
    } else if (flow) {
      screen = this.questionMessage(turn, flow, this.currentQuestion(flow), null);
      const { start, end } = pageRange(flow.options?.length ?? 0, flow.listPage ?? 0);
      // A number only means "option N" while option N is on the customer's screen.
      numbered = (flow.options ?? []).map((id, index) => (index >= start && index < end ? id : ''));
    } else if (lastQuestion === 'menu' || lastQuestion === 'my_appointments' || lastQuestion === 'info') {
      screen = this.menuMessage(turn, lastQuestion);
      numbered = optionsOf(screen).filter(({ id }) => id !== 'menu:main').map(({ id }) => id);
    } else {
      screen = { type: 'buttons', body: '', buttons: this.infoButtons(conv.language) };
    }

    if (BACK_PHRASES.has(reply)) {
      if (offeringHuman) return 'human:no';
      return optionsOf(screen).find(({ id }) => id.startsWith('back:'))?.id ?? 'menu:main';
    }
    const choice = numericChoice(text);
    if (choice !== null) return numbered[choice - 1] || null;
    return optionsOf(screen).find(({ title }) => normalizeShortReply(title) === reply)?.id ?? null;
  }

  /** One step back: from typing to the list, to the previous page, question, or menu. */
  private goBack(turn: Turn, flow: Flow): HandleResult {
    const question = this.currentQuestion(flow);
    if (flow.typing) return this.advance(turn, flow, { ask: question });
    if (flow.listPage) return this.advance(turn, flow, { ask: question, page: flow.listPage - 1 });

    const steps = STEPS[flow.action];
    const previous = steps[steps.indexOf(question) - 1];
    const onlyOneAppointment = () => listUpcomingAppointments(this.db, turn.userId, turn.nowMs).length <= 1;
    if (!previous || (previous === 'appointment' && onlyOneAppointment())) {
      return { replies: [flow.action === 'book' ? this.menu(turn) : this.openMenu(turn, 'my_appointments')] };
    }

    if (previous === 'appointment') {
      for (const key of ['targetAppointmentId', 'name', 'service', 'reason', 'date', 'time'] as const) delete flow[key];
    } else {
      delete flow[previous as 'name' | 'service' | 'date' | 'time' | 'reason'];
    }
    return this.advance(turn, flow, { ask: previous });
  }

  // ---------------------------------------------------------------------------
  // Filling fields
  // ---------------------------------------------------------------------------

  private setSlot(flow: Flow, ms: number): void {
    const { date, time } = localParts(ms, this.clinic.timezone);
    flow.date = date;
    flow.time = time;
  }

  /** Copies what the analyzer found into the flow, ignoring anything unusable. */
  private applyFields(turn: Turn, flow: Flow, ai: AiAnalysis, text: string): FieldUpdate {
    const before = JSON.stringify([flow.targetAppointmentId, summaryToken(flow)]);
    const result = (understood: boolean, pickedOfferedSlot = false): FieldUpdate => ({
      understood,
      changed: JSON.stringify([flow.targetAppointmentId, summaryToken(flow)]) !== before,
      pickedOfferedSlot,
    });

    const asking = this.currentQuestion(flow);
    const typedNumber = numericChoice(text);

    if (asking === 'appointment') {
      const chosen = flow.offeredAppointments?.[(ai.appointment_choice ?? 0) - 1];
      const picked = typedNumber === null && chosen !== undefined && this.applyOption(turn, flow, `appointment:${chosen}`);
      // The same message may also hold the new date or time.
      const when = this.applyDateTime(flow, ai);
      return result(picked || when);
    }
    if (flow.action === 'cancel') return result(false);

    if (asking === 'time' && flow.offeredSlots) {
      if (typedNumber !== null) {
        // "11" when only options 1-8 are on screen is an hour, if exactly one free slot fits it.
        const onTheHour = flow.offeredSlots.filter((iso) => {
          const [hour, minute] = localParts(Date.parse(iso), this.clinic.timezone).time.split(':').map(Number);
          return minute === 0 && (hour === typedNumber || hour === typedNumber + 12);
        });
        if (onTheHour.length !== 1) return result(false);
        this.setSlot(flow, Date.parse(onTheHour[0]));
        return result(true, true);
      }
      const { start, end } = pageRange(flow.offeredSlots.length, flow.listPage ?? 0);
      const index = (ai.selected_slot ?? 0) - 1;
      if (!ai.date && !ai.time && index >= start && index < end) {
        this.setSlot(flow, Date.parse(flow.offeredSlots[index]));
        return result(true, true);
      }
    }

    let understood = this.applyDateTime(flow, ai);
    if (flow.action === 'book') {
      const name = nameFromMessage(ai.name, text);
      const service = this.clinic.services.find((entry) => entry.name.toLowerCase() === ai.service?.toLowerCase());
      if (name) flow.name = name;
      if (service) flow.service = service.name;
      if (ai.reason) flow.reason = ai.reason;
      understood = understood || Boolean(name || service || ai.reason);
    }
    return result(understood);
  }

  private applyDateTime(flow: Flow, ai: AiAnalysis): boolean {
    if (flow.action === 'cancel' || (!ai.date && !ai.time)) return false;
    if (ai.date) flow.date = ai.date;
    if (ai.time) flow.time = ai.time;
    delete flow.offeredSlots;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Dates and free slots: always checked here against the schedule and database
  // ---------------------------------------------------------------------------

  /** Schedule-aligned, future, unbooked slots on one clinic-local date. */
  private freeSlots(date: string, nowMs: number): number[] {
    const tz = this.clinic.timezone;
    const dayStart = localToUtcMs(date, '00:00', tz);
    const dayEnd = localToUtcMs(addDays(date, 1, tz), '00:00', tz);
    if (dayStart === null || dayEnd === null) return [];
    const booked = listBookedStartTimes(this.db, dayStart, dayEnd);
    return theoreticalSlotsForDate(date, this.clinic).filter((ms) => ms > nowMs && !booked.has(ms));
  }

  /**
   * Checks the date and time held in the flow. When they cannot be booked it
   * removes them, points the flow at the nearest day with space, and returns
   * the explanation to show. Returns null when there is nothing to report.
   */
  private rejectUnavailable(turn: Turn, flow: Flow, conflict: boolean): string | null {
    if (flow.action === 'cancel' || !flow.date) return null;
    const tz = this.clinic.timezone;
    const { language, nowMs } = turn;
    const requestedDate = flow.date;
    const requestedTime = flow.time;

    if (requestedDate < clinicToday(nowMs, tz)) {
      delete flow.date;
      delete flow.time;
      return render(language, 'pastDateTime');
    }

    const free = this.freeSlots(requestedDate, nowMs);
    let sameAsCurrent = false;
    if (requestedTime) {
      const ms = localToUtcMs(requestedDate, requestedTime, tz);
      if (ms !== null && free.includes(ms)) return null;
      delete flow.time;
      sameAsCurrent =
        ms !== null &&
        flow.targetAppointmentId !== undefined &&
        getAppointment(this.db, flow.targetAppointmentId)?.startsAt === ms;
    }

    const conflictKey = flow.action === 'reschedule' ? 'rescheduleConflict' : 'bookingConflict';
    if (free.length > 0) {
      if (!requestedTime) return null;
      return render(language, sameAsCurrent ? 'sameTime' : conflict ? conflictKey : 'slotUnavailable');
    }

    delete flow.date;
    for (let offset = 1; offset <= SEARCH_DAYS; offset += 1) {
      const date = addDays(requestedDate, offset, tz);
      if (this.freeSlots(date, nowMs).length === 0) continue;
      flow.date = date;
      return conflict && requestedTime
        ? render(language, conflictKey)
        : render(language, 'noSlotsForDate', { date: formatDateLabel(requestedDate, tz) });
    }
    return render(language, 'noSlotsAvailable');
  }

  // ---------------------------------------------------------------------------
  // Asking for what is missing, one question at a time
  // ---------------------------------------------------------------------------

  /** The first question still open, in the order of STEPS. */
  private nextQuestion(flow: Flow): Question {
    if (flow.action !== 'book' && !flow.targetAppointmentId) return 'appointment';
    if (flow.action === 'cancel') return 'confirm';
    if (flow.action === 'book' && !flow.name) return 'name';
    if (flow.action === 'book' && !flow.service) return 'service';
    if (!flow.date) return 'date';
    if (!flow.time) return 'time';
    if (!flow.reason) return 'reason';
    return 'confirm';
  }

  /** The question on screen while it is still unanswered, otherwise the next open one. */
  private currentQuestion(flow: Flow): Question {
    switch (flow.asking) {
      case 'name':
      case 'service':
      case 'reason':
      case 'date':
        if (!flow[flow.asking]) return flow.asking;
        break;
      case 'time':
        if (flow.date && !flow.time) return 'time';
        break;
    }
    return this.nextQuestion(flow);
  }

  /** Validates what we have, then asks the next missing question or shows the summary. */
  private advance(turn: Turn, flow: Flow, options: AdvanceOptions = {}): HandleResult {
    if (flow.targetAppointmentId) {
      const target = getAppointment(this.db, flow.targetAppointmentId);
      if (!target || target.userId !== turn.userId || target.status !== 'booked' || target.startsAt <= turn.nowMs) {
        return this.noUpcoming(turn, flow.action);
      }
    }

    const rejection = this.rejectUnavailable(turn, flow, options.conflict ?? false);
    // After a rejection, settle the time straight away instead of asking something else first.
    const question = rejection ? (flow.date ? 'time' : 'date') : (options.ask ?? this.currentQuestion(flow));

    flow.step = question === 'confirm' ? 'confirm' : 'collect';
    flow.asking = question;
    flow.listPage = options.page ?? 0;
    flow.typing = (options.typing ?? false) && !rejection;
    delete flow.offeredSlots;
    delete flow.offeredAppointments;
    if (question === 'time') {
      flow.offeredSlots = this.freeSlots(flow.date!, turn.nowMs).map((ms) => new Date(ms).toISOString());
    }
    if (question === 'appointment') {
      const upcoming = listUpcomingAppointments(this.db, turn.userId, turn.nowMs);
      if (upcoming.length === 0) return this.noUpcoming(turn, flow.action);
      flow.offeredAppointments = upcoming.map((appointment) => appointment.id);
    }

    flow.options = this.questionOptions(turn, flow, question).map(({ id }) => id);
    saveConversation(this.db, turn.userId, { flow, lastQuestion: question }, turn.nowMs);
    const message = this.questionMessage(turn, flow, question, rejection);
    if (!options.prefix) return { replies: [message] };
    return { replies: [{ ...message, body: `${options.prefix}\n\n${message.body}` }] };
  }

  /** The predefined answers to a question, before paging. Empty when it must be typed. */
  private questionOptions(turn: Turn, flow: Flow, question: Question): ListOption[] {
    const { language, nowMs } = turn;
    const tz = this.clinic.timezone;
    if (flow.typing) return [];

    switch (question) {
      case 'appointment':
        return listUpcomingAppointments(this.db, turn.userId, nowMs).map((appointment) => ({
          id: `appointment:${appointment.id}`,
          title: formatSlot(appointment.startsAt, tz),
          description: appointment.reason,
          line: this.appointmentLine(appointment),
        }));
      case 'name': {
        const names = this.knownNames(turn);
        if (names.length === 0) return [];
        const other = render(language, 'optionOtherName');
        return [
          ...names.map((name) => ({
            id: nameOptionId(name),
            title: name,
            description: name.length > INTERACTIVE_LIMITS.rowTitle ? name : undefined,
            line: name,
          })),
          { id: 'name:other', title: other, line: other },
        ];
      }
      case 'service':
        return this.clinic.services.map(({ name, pricePkr }) => {
          const price = `PKR ${pricePkr.toLocaleString('en-US')}`;
          return {
            id: textOptionId('service', name),
            title: name,
            description: name.length > INTERACTIVE_LIMITS.rowTitle ? `${name} - ${price}` : price,
            line: `${name} - ${price}`,
          };
        });
      case 'date': {
        const today = clinicToday(nowMs, tz);
        const options: ListOption[] = [];
        for (let offset = 0; offset < DATE_LIST_DAYS; offset += 1) {
          const date = addDays(today, offset, tz);
          const count = this.freeSlots(date, nowMs).length;
          if (count === 0) continue;
          const title = formatDateLabel(date, tz);
          const description = render(language, 'freeTimes', { count });
          options.push({ id: `date:${date}`, title, description, line: `${title} (${description})` });
        }
        return options;
      }
      case 'time':
        return (flow.offeredSlots ?? []).map((iso) => {
          const ms = Date.parse(iso);
          return {
            id: `slot:${ms}`,
            title: formatTimeLabel(localParts(ms, tz).time),
            description: formatDateLabel(flow.date!, tz),
            line: formatSlot(ms, tz),
          };
        });
      case 'reason': {
        const reasons = this.clinic.reasons ?? [];
        if (reasons.length === 0) return [];
        const other = render(language, 'optionOtherReason');
        return [
          ...reasons.map((reason) => ({
            id: textOptionId('reason', reason.en),
            title: reason[language],
            description: reason[language].length > INTERACTIVE_LIMITS.rowTitle ? reason[language] : undefined,
            line: reason[language],
          })),
          { id: 'reason:other', title: other, line: other },
        ];
      }
      default:
        return [];
    }
  }

  private questionMessage(turn: Turn, flow: Flow, question: Question, rejection: string | null): InteractiveMessage {
    const { language } = turn;
    if (question === 'confirm') return this.confirmation(language, flow);

    const options = this.questionOptions(turn, flow, question);
    if (options.length === 0) {
      const body =
        question === 'name'
          ? render(language, flow.typing ? 'typeName' : 'askName')
          : question === 'reason'
            ? render(language, flow.typing ? 'typeReason' : 'askReason', { name: flow.name! })
            : [rejection, this.askDate(language, flow)].filter(Boolean).join('\n\n');
      const id = `back:${question}${flow.typing ? ':type' : ''}`;
      return { type: 'buttons', body, buttons: [{ id, title: render(language, 'buttonBack') }] };
    }

    const page = flow.listPage ?? 0;
    switch (question) {
      case 'appointment':
        return this.listMessage(language, question, page, options, {
          intro: render(language, 'chooseAppointment'),
          button: 'buttonChooseAppointment',
        });
      case 'name':
        return this.listMessage(language, question, page, options, {
          intro: render(language, 'chooseName'),
          button: 'buttonChooseName',
        });
      case 'service':
        return this.listMessage(language, question, page, options, {
          intro: render(language, 'askService'),
          button: 'buttonChooseService',
          prompt: 'chooseServicePrompt',
        });
      case 'time':
        return this.listMessage(language, question, page, options, {
          intro:
            rejection ??
            render(language, 'slotsForDate', { date: formatDateLabel(flow.date!, this.clinic.timezone) }),
          button: 'buttonChooseTime',
          prompt: 'chooseSlotPrompt',
        });
      case 'reason':
        return this.listMessage(language, question, page, options, {
          intro: render(language, 'askReason', { name: flow.name! }),
          button: 'buttonChooseReason',
        });
      default:
        return this.listMessage(language, question, page, options, {
          intro: [rejection, this.askDate(language, flow)].filter(Boolean).join('\n\n'),
          button: 'buttonChooseDate',
          prompt: 'chooseDatePrompt',
        });
    }
  }

  private askDate(language: Language, flow: Flow): string {
    const hoursShort = this.clinic.hours.shortText[language];
    if (flow.time) return render(language, 'askDateForTime', { time: formatTimeLabel(flow.time), hoursShort });
    const target = flow.targetAppointmentId ? getAppointment(this.db, flow.targetAppointmentId) : null;
    if (target) {
      return render(language, 'askNewDate', { datetime: formatDateTime(target.startsAt, this.clinic.timezone) });
    }
    return render(language, 'askDate', { hoursShort });
  }

  private appointmentLine(appointment: Appointment): string {
    return `${formatDateTime(appointment.startsAt, this.clinic.timezone)} (${appointment.reason})`;
  }

  /** Names worth suggesting. The customer still has to pick one. */
  private knownNames(turn: Turn): string[] {
    const { profileName } = getConversation(this.db, turn.userId, turn.nowMs);
    const names = [
      ...(profileName ? [profileName] : []),
      ...listPatientNames(this.db, turn.userId, MAX_NAME_SUGGESTIONS),
    ];
    const seen = new Set<string>();
    return names
      .filter((name) => !seen.has(name.toLowerCase()) && seen.add(name.toLowerCase()))
      .slice(0, MAX_NAME_SUGGESTIONS);
  }

  /** One page of numbered options, tappable as list rows and readable as text. */
  private listMessage(
    language: Language,
    question: Question,
    page: number,
    options: ListOption[],
    text: { intro: string; button: string; prompt?: string; backId?: string },
  ): InteractiveMessage {
    const { start, end, hasMore } = pageRange(options.length, page);
    const shown = options.slice(start, end);
    const back = render(language, 'buttonBack');
    const lines = [...shown.map((option, index) => `${start + index + 1}. ${option.line}`), `0. ${back}`];
    const rows: ListRow[] = shown.map(({ id, title, description }) => ({ id, title, description }));
    if (hasMore) {
      const nextPage = start / LIST_PAGE_SIZE + 1;
      rows.push({ id: `more:${question}:${nextPage}`, title: render(language, 'moreOptions') });
    }
    rows.push({ id: text.backId ?? `back:${question}`, title: back });
    return {
      type: 'list',
      body: `${text.intro}\n${lines.join('\n')}\n\n${render(language, text.prompt ?? 'chooseOptionPrompt')}`,
      button: render(language, text.button),
      rows,
    };
  }

  private humanOffer(language: Language): InteractiveMessage {
    return {
      type: 'buttons',
      body: render(language, 'offerHuman'),
      buttons: [
        { id: 'human:yes', title: render(language, 'buttonHuman') },
        { id: 'human:no', title: render(language, 'buttonContinue') },
      ],
    };
  }

  // ---------------------------------------------------------------------------
  // Menus
  // ---------------------------------------------------------------------------

  private menu(turn: Turn, bodyKey = 'help'): InteractiveMessage {
    return this.openMenu(turn, 'menu', bodyKey);
  }

  /** Shows a menu. Any unfinished request ends here. */
  private openMenu(turn: Turn, menu: MenuName, bodyKey?: string): InteractiveMessage {
    saveConversation(this.db, turn.userId, { flow: null, lastQuestion: menu }, turn.nowMs);
    return this.menuMessage(turn, menu, bodyKey);
  }

  private menuMessage(turn: Turn, menu: MenuName, bodyKey = 'help'): InteractiveMessage {
    const { language } = turn;
    const back = { id: 'menu:main', title: render(language, 'buttonBack') };
    const book = { id: 'menu:book', title: render(language, 'menuBook') };

    if (menu === 'info') {
      const human = render(language, 'buttonHuman');
      const options = [
        ...INFO_TOPICS.map(({ topic, label }) => ({
          id: `info:${topic}`,
          title: render(language, label),
          line: render(language, label),
        })),
        { id: 'human:yes', title: human, line: human },
      ];
      return this.listMessage(language, menu, 0, options, {
        intro: render(language, 'infoIntro'),
        button: 'buttonChooseTopic',
        backId: 'menu:main',
      });
    }

    if (menu === 'my_appointments') {
      const upcoming = listUpcomingAppointments(this.db, turn.userId, turn.nowMs);
      if (upcoming.length === 0) {
        return { type: 'buttons', body: render(language, 'noAppointments'), buttons: [book, back] };
      }
      const appointments = upcoming
        .slice(0, LIST_ROOM)
        .map((appointment) => this.appointmentLine(appointment))
        .join('\n');
      return {
        type: 'buttons',
        body: render(language, 'myAppointments', { appointments }),
        buttons: [
          { id: 'menu:reschedule', title: render(language, 'menuReschedule') },
          { id: 'menu:cancel', title: render(language, 'menuCancel') },
          back,
        ],
      };
    }

    return {
      type: 'buttons',
      body: render(language, bodyKey, {
        clinic: this.clinic.name,
        hoursShort: this.clinic.hours.shortText[language],
      }),
      buttons: [
        book,
        { id: 'menu:appointments', title: render(language, 'menuAppointments') },
        { id: 'menu:info', title: render(language, 'menuInfo') },
      ],
    };
  }

  /** Ends the current request and leaves a way back to the menu. */
  private finish(turn: Turn, body: string): HandleResult {
    saveConversation(this.db, turn.userId, { flow: null, lastQuestion: null }, turn.nowMs);
    return {
      replies: [
        { type: 'buttons', body, buttons: [{ id: 'menu:main', title: render(turn.language, 'menuMain') }] },
      ],
    };
  }

  private infoReply(turn: Turn, answer: string): HandleResult {
    saveConversation(this.db, turn.userId, { lastQuestion: null }, turn.nowMs);
    const buttons = this.infoButtons(turn.language);
    // Never cut a clinic fact short: a long answer goes out as plain text first.
    if (answer.length <= INTERACTIVE_LIMITS.buttonsBody) return { replies: [{ type: 'buttons', body: answer, buttons }] };
    return { replies: [answer, { type: 'buttons', body: render(turn.language, 'infoIntro'), buttons }] };
  }

  private infoButtons(language: Language): ReplyButton[] {
    return [
      { id: 'menu:info', title: render(language, 'buttonMoreInfo') },
      { id: 'menu:main', title: render(language, 'menuMain') },
    ];
  }

  private faqAnswer(language: Language, topic: FaqTopic | null): string | null {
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
  // Summary and saving
  // ---------------------------------------------------------------------------

  private summaryDetails(language: Language, flow: Flow): Record<string, string> {
    const startsAt = flow.date && flow.time ? localToUtcMs(flow.date, flow.time, this.clinic.timezone) : null;
    return {
      name: flow.name ?? '',
      serviceLine: flow.service ? render(language, 'serviceLine', { service: flow.service }) : '',
      reason: flow.reason ?? '',
      datetime: startsAt === null ? '' : formatDateTime(startsAt, this.clinic.timezone),
    };
  }

  private confirmation(language: Language, flow: Flow): InteractiveMessage {
    const details = this.summaryDetails(language, flow);
    const target = flow.targetAppointmentId ? getAppointment(this.db, flow.targetAppointmentId) : null;
    const current = target ? formatDateTime(target.startsAt, this.clinic.timezone) : '';
    const token = summaryToken(flow);
    const [body, yes, no] =
      flow.action === 'book'
        ? [render(language, 'confirmBooking', details), 'buttonConfirmBook', 'buttonNo']
        : flow.action === 'reschedule'
          ? [
              render(language, 'confirmReschedule', { ...details, oldDatetime: current }),
              'buttonConfirmReschedule',
              'buttonNo',
            ]
          : [render(language, 'confirmCancel', { ...details, datetime: current }), 'buttonConfirmCancel', 'buttonKeep'];
    return {
      type: 'buttons',
      body,
      buttons: [
        { id: `confirm:yes:${token}`, title: render(language, yes) },
        { id: `confirm:no:${token}`, title: render(language, no) },
        { id: 'back:confirm', title: render(language, 'buttonBack') },
      ],
    };
  }

  /** Runs only after an explicit yes, and re-checks everything before writing. */
  private execute(turn: Turn, flow: Flow): HandleResult {
    const { language, nowMs } = turn;
    if (this.nextQuestion(flow) !== 'confirm') return this.advance(turn, flow);

    const target = flow.targetAppointmentId ? getAppointment(this.db, flow.targetAppointmentId) : null;
    if (flow.action !== 'book' && (!target || target.userId !== turn.userId)) return this.noUpcoming(turn, flow.action);

    try {
      if (flow.action === 'cancel') {
        cancelAppointment(this.db, target!.id, nowMs);
        return this.finish(turn, render(language, 'cancelled'));
      }

      const startsAt = localToUtcMs(flow.date!, flow.time!, this.clinic.timezone);
      if (startsAt === null || !this.freeSlots(flow.date!, nowMs).includes(startsAt)) throw new SlotTakenError();
      const endsAt = startsAt + this.clinic.appointmentMinutes * 60_000;
      if (flow.action === 'book') {
        createAppointment(
          this.db,
          {
            userId: turn.userId,
            patientName: flow.name!,
            service: flow.service!,
            reason: flow.reason!,
            startsAt,
            endsAt,
          },
          nowMs,
        );
      } else {
        rescheduleAppointment(this.db, target!.id, startsAt, endsAt, nowMs);
      }
    } catch (error) {
      if (error instanceof SlotTakenError) return this.advance(turn, flow, { conflict: true });
      if (error instanceof AppointmentNotActiveError) return this.noUpcoming(turn, flow.action);
      throw error;
    }

    const key = flow.action === 'book' ? 'booked' : 'rescheduled';
    return this.finish(turn, render(language, key, this.summaryDetails(language, flow)));
  }
}
