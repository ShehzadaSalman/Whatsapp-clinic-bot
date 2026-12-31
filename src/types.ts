export type Language = 'en' | 'ur' | 'roman_ur';

export const LANGUAGES: readonly Language[] = ['en', 'ur', 'roman_ur'];

export type AiProviderName = 'openai' | 'anthropic' | 'gemini' | 'none';

export type AppointmentStatus = 'booked' | 'cancelled';

export type ConversationMode = 'bot' | 'human';

export type FlowAction = 'book' | 'reschedule' | 'cancel';

export type FlowStep = 'collect' | 'confirm';

/** What the bot last asked the customer. Short replies are read in this light. */
export type Question =
  | 'menu'
  | 'my_appointments'
  | 'info'
  | 'appointment'
  | 'name'
  | 'service'
  | 'date'
  | 'time'
  | 'reason'
  | 'confirm'
  | 'offer_human';

/**
 * Everything the booking state machine needs. It is stored as JSON on the
 * conversation row. Dates/times are clinic-local wall-clock strings; offered
 * slots are UTC ISO instants so they can be compared safely.
 */
export interface Flow {
  /** The customer's intent. */
  action: FlowAction;
  step: FlowStep;
  name?: string;
  /** Always the exact name of a service in clinic.config.json. */
  service?: string;
  reason?: string;
  /** Clinic-local date, YYYY-MM-DD. */
  date?: string;
  /** Clinic-local time, HH:mm (24-hour). */
  time?: string;
  /** Appointment being rescheduled or cancelled. */
  targetAppointmentId?: number;
  /** Free slots currently offered to the customer (UTC ISO strings). */
  offeredSlots?: string[];
  /** Upcoming appointment IDs offered for selection. */
  offeredAppointments?: number[];
  /** The question on the customer's screen. */
  asking?: Question;
  /** IDs of every option for that question, in the order they are numbered. */
  options?: string[];
  /** Page of the list currently on the customer's screen (0-based). */
  listPage?: number;
  /** The customer chose "Another name" or "Other reason" and is about to type it. */
  typing?: boolean;
}

export interface User {
  id: number;
  waId: string | null;
  bsuid: string | null;
  parentBsuid: string | null;
  lastInboundAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Conversation {
  userId: number;
  language: Language;
  mode: ConversationMode;
  flow: Flow | null;
  lastQuestion: Question | null;
  /** Consecutive messages the bot could not understand. */
  failedAttempts: number;
  /** Name on the customer's WhatsApp profile; only ever offered as a suggestion. */
  profileName: string | null;
  handoverReason: string | null;
  handoverAt: number | null;
  updatedAt: number;
}

export interface Appointment {
  id: number;
  userId: number;
  patientName: string;
  /** Null for appointments booked before services were recorded. */
  service: string | null;
  reason: string;
  startsAt: number;
  endsAt: number;
  status: AppointmentStatus;
  createdAt: number;
  updatedAt: number;
}

export interface OutboundRecord {
  wamid: string;
  userId: number | null;
  kind: string;
  status: string;
  statusRank: number;
  errorCode: number | null;
  errorTitle: string | null;
  errorDetails: string | null;
  fbtraceId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ClinicScheduleDay {
  days: string[];
  open: string;
  close: string;
}

export interface Clinic {
  name: string;
  timezone: string;
  address: string;
  appointmentMinutes: number;
  hours: {
    schedule: ClinicScheduleDay[];
    text: Record<Language, string>;
    shortText: Record<Language, string>;
  };
  doctors: Array<{ name: string; specialty: string }>;
  services: Array<{ name: string; pricePkr: number }>;
  /** Common visit reasons to choose from. Without them the reason is typed. */
  reasons?: Array<Record<Language, string>>;
}

export type FaqTopic =
  | 'hours'
  | 'address'
  | 'doctors'
  | 'services'
  | 'prices'
  | 'appointment_length'
  | 'other';

export type AiIntent =
  | 'book'
  | 'reschedule'
  | 'cancel'
  | 'faq'
  | 'confirm'
  | 'deny'
  | 'provide_info'
  | 'greeting'
  | 'handover'
  | 'other';

export interface AiAnalysis {
  language: Language;
  intent: AiIntent;
  name: string | null;
  /** Exact configured service name, if the customer clearly named one. */
  service: string | null;
  reason: string | null;
  /** Clinic-local date YYYY-MM-DD, if the customer clearly stated one. */
  date: string | null;
  /** Clinic-local 24-hour time HH:mm, if the customer clearly stated one. */
  time: string | null;
  /** 1-based index into the offered slots list. */
  selected_slot: number | null;
  /** 1-based index into the offered appointments list. */
  appointment_choice: number | null;
  /** Only used for safe greeting / small-talk replies. */
  reply: string | null;
  needs_handover: boolean;
  handover_reason: string | null;
  emergency: boolean;
  faq_topic: FaqTopic | null;
}

export interface OfferedSlot {
  index: number;
  iso: string;
  label: string;
}

export interface OfferedAppointment {
  index: number;
  id: number;
  label: string;
}

export interface AiAnalyzeInput {
  text: string;
  languageHint: Language;
  nowMs: number;
  clinic: Clinic;
  flow: Flow | null;
  lastQuestion: Question | null;
  offeredSlots: OfferedSlot[];
  offeredAppointments: OfferedAppointment[];
}

export interface ReplyButton {
  id: string;
  title: string;
}

export interface ListRow extends ReplyButton {
  description?: string;
}

/** A tappable WhatsApp message. Its body must also make sense to someone who types. */
export type InteractiveMessage =
  | { type: 'buttons'; body: string; buttons: ReplyButton[] }
  | { type: 'list'; body: string; button: string; rows: ListRow[] };

export type OutgoingMessage = string | InteractiveMessage;

export interface HandleResult {
  /** Replies to send, in order. */
  replies: OutgoingMessage[];
  handover?: {
    reason: string;
  };
}
