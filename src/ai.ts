import type { AiAnalyzeInput, AiAnalysis, AiProviderName, Clinic, FaqTopic, Language } from './types';
import { LANGUAGES } from './types';
import { addDays, clinicNow, clinicToday, formatDateLabel, isHhMm, isIsoDate } from './time';
import { LocalAiClient } from './local-ai';

/** Providers that call an external HTTP API. `none` uses the built-in local rules. */
export type HttpProviderName = Exclude<AiProviderName, 'none'>;

export interface AiClient {
  analyze(input: AiAnalyzeInput): Promise<AiAnalysis>;
}

export class AiProviderError extends Error {
  readonly provider: AiProviderName;
  readonly status: number | null;

  constructor(provider: AiProviderName, message: string, status: number | null = null) {
    super(message);
    this.name = 'AiProviderError';
    this.provider = provider;
    this.status = status;
  }
}

export type FetchLike = typeof fetch;

const INTENTS = [
  'book',
  'reschedule',
  'cancel',
  'faq',
  'confirm',
  'deny',
  'provide_info',
  'greeting',
  'handover',
  'other',
] as const;

const FAQ_TOPICS: readonly FaqTopic[] = [
  'hours',
  'address',
  'doctors',
  'services',
  'prices',
  'appointment_length',
  'other',
];

const HANDOVER_REASONS = ['emergency', 'medical_advice', 'human_requested', 'out_of_scope', 'uncertain'] as const;

/**
 * The JSON every hosted provider must return. Every field is required and
 * nullable, so an unknown value is an explicit null rather than a guess.
 */
export function analysisSchema(clinic: Clinic): Record<string, unknown> {
  const nullable = (schema: Record<string, unknown>, description: string) => ({
    description,
    anyOf: [schema, { type: 'null' }],
  });
  const text = { type: 'string' };
  const integer = { type: 'integer' };
  const properties = {
    language: { type: 'string', enum: [...LANGUAGES] },
    intent: { type: 'string', enum: [...INTENTS] },
    name: nullable(text, 'Patient name exactly as the customer wrote it, in the same script'),
    service: nullable({ type: 'string', enum: clinic.services.map((service) => service.name) }, 'Requested service'),
    reason: nullable(text, 'Short visit reason in the words of the customer'),
    date: nullable(text, 'YYYY-MM-DD'),
    time: nullable(text, '24-hour HH:mm'),
    selected_slot: nullable(integer, '1-based index into offeredSlots'),
    appointment_choice: nullable(integer, '1-based index into offeredAppointments'),
    needs_handover: { type: 'boolean' },
    handover_reason: nullable({ type: 'string', enum: [...HANDOVER_REASONS] }, 'Set only with needs_handover'),
    emergency: { type: 'boolean' },
    faq_topic: nullable({ type: 'string', enum: [...FAQ_TOPICS] }, 'Set only with the faq intent'),
  };
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

export function normalizeAiAnalysis(raw: unknown, languageHint: Language): AiAnalysis {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const language = LANGUAGES.includes(value.language as Language)
    ? (value.language as Language)
    : languageHint;
  const intent = (INTENTS as readonly string[]).includes(value.intent as string)
    ? (value.intent as AiAnalysis['intent'])
    : 'other';
  const faqTopic = (FAQ_TOPICS as readonly string[]).includes(value.faq_topic as string)
    ? (value.faq_topic as FaqTopic)
    : null;
  const cleanString = (input: unknown, max: number): string | null => {
    if (typeof input !== 'string') return null;
    const text = input.replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, max) : null;
  };
  const positiveInt = (input: unknown): number | null => {
    if (typeof input !== 'number' || !Number.isInteger(input) || input < 1) return null;
    return input;
  };
  const reason = cleanString(value.handover_reason, 60);

  return {
    language,
    intent,
    name: cleanString(value.name, 100),
    service: cleanString(value.service, 200),
    reason: cleanString(value.reason, 300),
    date: isIsoDate(value.date) ? value.date : null,
    time: isHhMm(value.time) ? value.time : null,
    selected_slot: positiveInt(value.selected_slot),
    appointment_choice: positiveInt(value.appointment_choice),
    reply: cleanString(value.reply, 1000),
    needs_handover: value.needs_handover === true,
    handover_reason: reason ? reason.toLowerCase().replace(/[^a-z_]/g, '_') : null,
    emergency: value.emergency === true,
    faq_topic: faqTopic,
  };
}

/** Spelled-out dates, so weekdays and "tomorrow" are looked up instead of calculated. */
function upcomingDates(input: AiAnalyzeInput): string {
  const tz = input.clinic.timezone;
  const today = clinicToday(input.nowMs, tz);
  return Array.from({ length: 14 }, (_, offset) => {
    const date = addDays(today, offset, tz);
    const note = offset === 0 ? ' (today)' : offset === 1 ? ' (tomorrow)' : '';
    return `${date} = ${formatDateLabel(date, tz)}${note}`;
  }).join('; ');
}

function systemPrompt(input: AiAnalyzeInput): string {
  return [
    'You are the language-understanding component of a clinic WhatsApp receptionist.',
    'You do not talk to the patient directly. Return ONLY one JSON object, no markdown.',
    'Fill a field only when the customer stated it. Leave every other field null. Never guess and never repeat values from activeFlow.',
    'Never diagnose, prescribe, give medical advice, or invent clinic facts, prices, doctors, hours or availability.',
    '',
    'CLINIC FACTS (the only allowed source of factual answers):',
    JSON.stringify({
      name: input.clinic.name,
      timezone: input.clinic.timezone,
      address: input.clinic.address,
      hours: input.clinic.hours.text,
      hoursShort: input.clinic.hours.shortText,
      appointmentMinutes: input.clinic.appointmentMinutes,
      doctors: input.clinic.doctors,
      services: input.clinic.services,
    }),
    '',
    `The clinic-local time is ${clinicNow(input.nowMs, input.clinic.timezone).toFormat('HH:mm')} (${input.clinic.timezone}). Dates: ${upcomingDates(input)}.`,
    'Resolve relative dates (today, tomorrow, Monday, kal, aaj) with that list.',
    'Dates must be YYYY-MM-DD and times 24-hour HH:mm in clinic-local time. If a date or time is ambiguous or not stated, use null.',
    'When am/pm is missing, use the reading that falls inside opening hours; if both or neither do, use null.',
    'Do not judge whether a date or slot is available. The application checks that.',
    '',
    'Classify the latest user message into exactly one intent:',
    '- book: wants a new appointment',
    '- reschedule: wants to change an appointment that is already saved. Changing a detail of the booking in activeFlow is provide_info',
    '- cancel: wants to cancel an existing appointment',
    '- faq: asks a question, also in the middle of a booking. Set faq_topic, using "other" when CLINIC FACTS do not answer it. Still fill any booking fields stated in the same message.',
    '- confirm: a clear affirmative answer to the pending confirmation (yes, haan, ji, theek hai, book it)',
    '- deny: a clear negative answer to the pending question, or asks to stop/abort the current request',
    '- provide_info: supplies a name, reason, date, time or chooses from offered options during a flow',
    '- greeting: hello, thanks, goodbye, small talk without a request',
    '- handover: explicitly asks for a human/team member/staff',
    '- other: anything else',
    '',
    'Extraction rules:',
    '- lastQuestion is what the bot just asked; read short replies as answers to it. A question typed in reply is faq, never a name or reason.',
    '- service must be one of the CLINIC FACTS services and only when the customer clearly means that one; a symptom alone is a reason, not a service.',
    '- Extract name/reason only when explicitly stated. Reason must be a short visit reason (e.g. dental check-up, fever, follow-up), never a detailed medical history.',
    '- Use offeredSlots/appointments to set selected_slot/appointment_choice (1-based) when the user picks one by number or clearly refers to it.',
    '- If the user gives a new date/time during a flow, extract date and/or time even if they also say something else.',
    '- For a reschedule intent, date/time always mean the NEW desired appointment time. If the user only refers to when the existing appointment is (e.g. "reschedule my Friday appointment"), leave date/time null.',
    '- During a pending YES/NO confirmation, cancel/no/stop/never mind means deny. Use cancel intent only when the user wants to cancel an existing appointment.',
    '',
    'Safety rules:',
    '- emergency=true for possible emergencies: chest pain, trouble breathing, severe bleeding, unconsciousness, stroke, seizure, suicidal thoughts, severe allergic reaction, or any wording that sounds urgent. For emergencies also set needs_handover=true and handover_reason="emergency".',
    '- needs_handover=true and handover_reason="medical_advice" for diagnosis, treatment, medicines/dosage, test interpretation, or any clinical advice request.',
    '- needs_handover=true and handover_reason="human_requested" when the user asks for a person.',
    '- needs_handover=true and handover_reason="out_of_scope" for billing, refunds, complaints, insurance claims or medical records.',
    '- needs_handover=true and handover_reason="uncertain" when you are not confident you understood or the request is ambiguous.',
    '- Do not set needs_handover merely because the user is booking, rescheduling, cancelling or asking a covered FAQ.',
    '',
    'Return JSON matching this schema:',
    JSON.stringify(analysisSchema(input.clinic)),
  ].join('\n');
}

function userPrompt(input: AiAnalyzeInput): string {
  return JSON.stringify({
    languageHint: input.languageHint,
    activeFlow: input.flow
      ? {
          action: input.flow.action,
          step: input.flow.step,
          hasName: Boolean(input.flow.name),
          hasService: Boolean(input.flow.service),
          hasReason: Boolean(input.flow.reason),
          hasDate: Boolean(input.flow.date),
          hasTime: Boolean(input.flow.time),
        }
      : null,
    lastQuestion: input.lastQuestion,
    offeredSlots: input.offeredSlots,
    offeredAppointments: input.offeredAppointments,
    text: input.text,
  });
}

function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // fall through
      }
    }
    throw new Error('AI response was not valid JSON');
  }
}

async function postJson(
  provider: AiProviderName,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  fetchImpl: FetchLike,
): Promise<any> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error: any) {
    throw new AiProviderError(provider, `AI request failed: ${error?.name ?? 'network error'}`);
  }
  const raw = await response.text();
  if (!response.ok) {
    throw new AiProviderError(provider, `AI provider returned HTTP ${response.status}`, response.status);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new AiProviderError(provider, 'AI provider returned non-JSON HTTP body', response.status);
  }
}

export class HttpAiClient implements AiClient {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly config: { provider: HttpProviderName; apiKey: string; model: string; baseUrl: string },
    options: { fetchImpl?: FetchLike } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async analyze(input: AiAnalyzeInput): Promise<AiAnalysis> {
    const system = systemPrompt(input);
    const user = userPrompt(input);
    const schema = analysisSchema(input.clinic);
    let text: string;

    if (this.config.provider === 'openai') {
      const data = await postJson(
        'openai',
        `${this.config.baseUrl}/chat/completions`,
        { authorization: `Bearer ${this.config.apiKey}` },
        {
          model: this.config.model,
          temperature: 0,
          response_format: { type: 'json_schema', json_schema: { name: 'message_analysis', strict: true, schema } },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        },
        this.fetchImpl,
      );
      text = data?.choices?.[0]?.message?.content;
    } else if (this.config.provider === 'anthropic') {
      const data = await postJson(
        'anthropic',
        `${this.config.baseUrl}/v1/messages`,
        { 'x-api-key': this.config.apiKey, 'anthropic-version': '2023-06-01' },
        {
          model: this.config.model,
          // Leaves room for thinking, which current models do before answering.
          max_tokens: 4096,
          output_config: { format: { type: 'json_schema', schema } },
          system,
          messages: [{ role: 'user', content: user }],
        },
        this.fetchImpl,
      );
      text = Array.isArray(data?.content)
        ? data.content
            .filter((part: any) => part?.type === 'text')
            .map((part: any) => part.text)
            .join('')
        : undefined;
    } else {
      const data = await postJson(
        'gemini',
        `${this.config.baseUrl}/v1beta/models/${encodeURIComponent(this.config.model)}:generateContent`,
        { 'x-goog-api-key': this.config.apiKey },
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            responseJsonSchema: schema,
            maxOutputTokens: 4096,
          },
        },
        this.fetchImpl,
      );
      text = Array.isArray(data?.candidates?.[0]?.content?.parts)
        ? data.candidates[0].content.parts.map((part: any) => part?.text ?? '').join('')
        : undefined;
    }

    if (typeof text !== 'string' || !text.trim()) {
      throw new AiProviderError(this.config.provider, 'AI provider returned an empty response');
    }
    try {
      return normalizeAiAnalysis(extractJson(text), input.languageHint);
    } catch (error: any) {
      throw new AiProviderError(this.config.provider, error?.message ?? 'Could not parse AI response');
    }
  }
}

export function createAiClient(
  config: { provider: AiProviderName; apiKey: string; model: string; baseUrl: string },
  options: { fetchImpl?: FetchLike } = {},
): AiClient {
  const provider = config.provider;
  if (provider === 'none') return new LocalAiClient();
  return new HttpAiClient({ ...config, provider }, options);
}
