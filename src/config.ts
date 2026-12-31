import fs from 'node:fs';
import path from 'node:path';
import type { AiProviderName, Clinic, Language } from './types';
import { LANGUAGES } from './types';
import { isLogLevel, type LogLevel } from './logger';
import { DEFAULT_RETENTION_DAYS } from './retention';

export interface WhatsAppConfig {
  token: string;
  phoneNumberId: string;
  wabaId: string | null;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
  maxRetries: number;
  retryBaseDelayMs: number;
  outsideWindowTemplate: { name: string; language: string };
  staffHandoverTemplate: { name: string; language: string };
}

export interface StaffConfig {
  whatsappNumber: string | null;
  alertWebhookUrl: string | null;
  alertWebhookToken: string | null;
}

export interface AiConfig {
  provider: AiProviderName;
  apiKey: string;
  model: string;
  baseUrl: string;
}

export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  logLevel: LogLevel;
  /** Automatic deletion window for chat data, in days. Appointments are kept. */
  retentionDays: number;
  whatsapp: WhatsAppConfig;
  staff: StaffConfig;
  ai: AiConfig;
  clinic: Clinic;
}

type HttpProvider = Exclude<AiProviderName, 'none'>;

const DEFAULT_MODELS: Record<HttpProvider, string> = {
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-5-6',
  gemini: 'gemini-2.5-flash',
};

const DEFAULT_BASE_URLS: Record<HttpProvider, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

const REQUIRED_SECRETS = [
  'WHATSAPP_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_VERIFY_TOKEN',
] as const;

function envValue(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function digitsOnly(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}

function parsePositiveInt(name: string, raw: string | null, fallback: number, allowZero = false): number {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${name} must be ${allowZero ? 'zero or more' : 'a positive integer'}`);
  }
  return value;
}

export function loadClinicConfig(filePath: string): Clinic {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`Could not read clinic config at ${filePath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Clinic config at ${filePath} is not valid JSON`);
  }

  return validateClinicConfig(parsed);
}

export function validateClinicConfig(value: unknown): Clinic {
  if (!value || typeof value !== 'object') throw new Error('clinic config must be an object');
  const c = value as Record<string, any>;

  if (typeof c.name !== 'string' || !c.name.trim()) throw new Error('clinic.name is required');
  if (typeof c.timezone !== 'string' || !c.timezone.trim()) throw new Error('clinic.timezone is required');
  if (typeof c.address !== 'string' || !c.address.trim()) throw new Error('clinic.address is required');
  if (!Number.isInteger(c.appointmentMinutes) || c.appointmentMinutes <= 0 || c.appointmentMinutes > 240) {
    throw new Error('clinic.appointmentMinutes must be a positive integer');
  }
  if (!c.hours || !Array.isArray(c.hours.schedule) || c.hours.schedule.length === 0) {
    throw new Error('clinic.hours.schedule must be a non-empty array');
  }

  for (const block of c.hours.schedule) {
    if (!block || !Array.isArray(block.days) || block.days.length === 0) {
      throw new Error('each clinic.hours.schedule entry needs a days array');
    }
    for (const day of block.days) {
      if (!['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].includes(day)) {
        throw new Error(`unsupported clinic schedule day: ${String(day)}`);
      }
    }
    for (const key of ['open', 'close'] as const) {
      if (typeof block[key] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(block[key])) {
        throw new Error(`clinic schedule ${key} must be HH:mm`);
      }
    }
    if (toMinutes(block.open) >= toMinutes(block.close)) {
      throw new Error('clinic schedule open must be before close');
    }
  }

  if (!c.hours.text || !c.hours.shortText) throw new Error('clinic.hours.text and shortText are required');
  for (const lang of LANGUAGES) {
    if (typeof c.hours.text[lang] !== 'string' || !c.hours.text[lang].trim()) {
      throw new Error(`clinic.hours.text.${lang} is required`);
    }
    if (typeof c.hours.shortText[lang] !== 'string' || !c.hours.shortText[lang].trim()) {
      throw new Error(`clinic.hours.shortText.${lang} is required`);
    }
  }

  if (!Array.isArray(c.doctors) || c.doctors.length === 0) throw new Error('clinic.doctors is required');
  for (const doctor of c.doctors) {
    if (!doctor || typeof doctor.name !== 'string' || !doctor.name.trim() || typeof doctor.specialty !== 'string') {
      throw new Error('each doctor needs name and specialty');
    }
  }

  if (!Array.isArray(c.services) || c.services.length === 0) throw new Error('clinic.services is required');
  const serviceNames = new Set<string>();
  for (const service of c.services) {
    if (!service || typeof service.name !== 'string' || !service.name.trim()) {
      throw new Error('each service needs a name');
    }
    if (typeof service.pricePkr !== 'number' || !Number.isFinite(service.pricePkr) || service.pricePkr < 0) {
      throw new Error(`service "${service.name}" needs a non-negative pricePkr`);
    }
    const key = service.name.trim().toLowerCase();
    if (serviceNames.has(key)) throw new Error(`service "${service.name}" is listed twice`);
    serviceNames.add(key);
  }

  if (c.reasons !== undefined) {
    if (!Array.isArray(c.reasons)) throw new Error('clinic.reasons must be an array');
    for (const reason of c.reasons) {
      for (const lang of LANGUAGES) {
        if (typeof reason?.[lang] !== 'string' || !reason[lang].trim()) {
          throw new Error(`each clinic.reasons entry needs ${lang} text`);
        }
      }
    }
    if (new Set(c.reasons.map((reason: any) => reason.en.trim().toLowerCase())).size !== c.reasons.length) {
      throw new Error('clinic.reasons must be unique');
    }
  }

  return c as Clinic;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const missing = REQUIRED_SECRETS.filter((key) => !envValue(env, key));
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}. See .env.example.`);
  }

  const aiDisabled = (envValue(env, 'AI_ENABLED') ?? '').toLowerCase() === 'false';
  const providerRaw = (envValue(env, 'AI_PROVIDER') ?? (aiDisabled ? 'none' : 'openai')).toLowerCase();
  if (providerRaw !== 'openai' && providerRaw !== 'anthropic' && providerRaw !== 'gemini' && providerRaw !== 'none') {
    throw new Error('AI_PROVIDER must be one of: openai, anthropic, gemini, none');
  }
  const provider = providerRaw as AiProviderName;
  const apiKey = envValue(env, 'AI_API_KEY');
  if (provider !== 'none' && !apiKey) {
    throw new Error(
      'Missing required environment variables: AI_API_KEY (or set AI_PROVIDER=none to run the built-in rules without an AI provider). See .env.example.',
    );
  }
  const httpProvider = provider === 'none' ? null : (provider as HttpProvider);

  const clinicPath = path.resolve(envValue(env, 'CLINIC_CONFIG_PATH') ?? 'clinic.config.json');
  const clinic = loadClinicConfig(clinicPath);

  const logLevelRaw = envValue(env, 'LOG_LEVEL') ?? 'info';
  if (!isLogLevel(logLevelRaw)) throw new Error('LOG_LEVEL must be debug, info, warn, error or silent');

  const staffWebhook = envValue(env, 'STAFF_ALERT_WEBHOOK_URL');
  if (staffWebhook) {
    try {
      const parsed = new URL(staffWebhook);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('bad protocol');
    } catch {
      throw new Error('STAFF_ALERT_WEBHOOK_URL must be a valid http(s) URL');
    }
  }

  const language = (value: string | null, fallback: string): string => value ?? fallback;

  return {
    port: parsePositiveInt('PORT', envValue(env, 'PORT'), 3000),
    host: envValue(env, 'HOST') ?? '0.0.0.0',
    dbPath: envValue(env, 'DB_PATH') ?? './data/clinic.db',
    logLevel: logLevelRaw,
    retentionDays: parsePositiveInt(
      'DATA_RETENTION_DAYS',
      envValue(env, 'DATA_RETENTION_DAYS'),
      DEFAULT_RETENTION_DAYS,
    ),
    whatsapp: {
      token: envValue(env, 'WHATSAPP_TOKEN')!,
      phoneNumberId: envValue(env, 'WHATSAPP_PHONE_NUMBER_ID')!,
      wabaId: envValue(env, 'WHATSAPP_WABA_ID'),
      appSecret: envValue(env, 'WHATSAPP_APP_SECRET')!,
      verifyToken: envValue(env, 'WHATSAPP_VERIFY_TOKEN')!,
      apiVersion: envValue(env, 'WHATSAPP_API_VERSION') ?? 'v25.0',
      maxRetries: parsePositiveInt('WHATSAPP_MAX_RETRIES', envValue(env, 'WHATSAPP_MAX_RETRIES'), 3, true),
      retryBaseDelayMs: parsePositiveInt('WHATSAPP_RETRY_BASE_MS', envValue(env, 'WHATSAPP_RETRY_BASE_MS'), 500, true),
      outsideWindowTemplate: {
        name: language(envValue(env, 'OUTSIDE_WINDOW_TEMPLATE_NAME'), 'clinic_update'),
        language: language(envValue(env, 'OUTSIDE_WINDOW_TEMPLATE_LANGUAGE'), 'en_US'),
      },
      staffHandoverTemplate: {
        name: language(envValue(env, 'STAFF_HANDOVER_TEMPLATE_NAME'), 'staff_handover'),
        language: language(envValue(env, 'STAFF_HANDOVER_TEMPLATE_LANGUAGE'), 'en_US'),
      },
    },
    staff: {
      whatsappNumber: digitsOnly(envValue(env, 'STAFF_WHATSAPP_NUMBER')),
      alertWebhookUrl: staffWebhook,
      alertWebhookToken: envValue(env, 'STAFF_ALERT_WEBHOOK_TOKEN'),
    },
    ai: {
      provider,
      apiKey: httpProvider ? apiKey! : '',
      model: httpProvider ? envValue(env, 'AI_MODEL') ?? DEFAULT_MODELS[httpProvider] : 'local-rules',
      baseUrl: httpProvider
        ? (envValue(env, 'AI_BASE_URL') ?? DEFAULT_BASE_URLS[httpProvider]).replace(/\/+$/, '')
        : '',
    },
    clinic,
  };
}

export function emptyLanguageMap(): Record<Language, string> {
  return { en: '', ur: '', roman_ur: '' };
}
