export type Language = 'en' | 'ur' | 'roman_ur';

export const LANGUAGES: readonly Language[] = ['en', 'ur', 'roman_ur'];

export type AiProviderName = 'openai' | 'anthropic' | 'gemini' | 'none';

export type AppointmentStatus = 'booked' | 'cancelled';

export type ConversationMode = 'bot' | 'human';

export type FlowAction = 'book' | 'reschedule' | 'cancel';

export type FlowStep = 'collect' | 'confirm';

/**
 * Everything the booking state machine needs. It is stored as JSON on the
 * conversation row. Dates/times are clinic-local wall-clock strings; offered
 * slots are UTC ISO instants so they can be compared safely.
 */
export interface Flow {
  action: FlowAction;
  step: FlowStep;
  name?: string;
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
  /** Used only when step === 'confirm'. */
  confirmKind?: FlowAction;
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
  handoverReason: string | null;
  handoverAt: number | null;
  updatedAt: number;
}

export interface Appointment {
  id: number;
  userId: number;
  patientName: string;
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
  offeredSlots: OfferedSlot[];
  offeredAppointments: OfferedAppointment[];
}

export interface HandleResult {
  /** Replies to send, in order. Usually exactly one message. */
  replies: string[];
  handover?: {
    reason: string;
  };
}
