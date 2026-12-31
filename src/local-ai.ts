import { DateTime } from 'luxon';
import type { AiClient } from './ai';
import type { AiAnalysis, AiAnalyzeInput, AiIntent, Clinic, FaqTopic, Flow, Language, Question } from './types';

/**
 * Deterministic, rule-based replacement for the hosted AI language layer.
 * It only classifies the message and extracts fields; every reply, clinic fact,
 * slot and booking decision is still produced and validated by the app code.
 * When it is not confident it leaves fields empty, so the engine asks again
 * (and then offers a human) instead of guessing.
 */
export class LocalAiClient implements AiClient {
  async analyze(input: AiAnalyzeInput): Promise<AiAnalysis> {
    return analyzeLocally(input);
  }
}

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

/** Converts Arabic-Indic / Extended Arabic-Indic digits to ASCII, one char per digit. */
function normalizeDigits(text: string): string {
  return text.replace(/[۰-۹٠-٩]/g, (ch) => {
    const code = ch.charCodeAt(0);
    const base = code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - base);
  });
}

function normalizeText(text: string): string {
  return normalizeDigits(text).replace(/[’‘`´]/g, "'").replace(/\s+/g, ' ').trim();
}

function blankRange(text: string, start: number, end: number): string {
  return text.slice(0, start) + ' '.repeat(Math.max(0, end - start)) + text.slice(end);
}

function cleanSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeShort(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.'!,;:"()\-_/\\]+/g, ' ')
    .replace(/[۔،؟]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Language detection (English / Urdu script / Roman Urdu)
// ---------------------------------------------------------------------------

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;

const ROMAN_URDU_MARKERS =
  /\b(hai|hain|hoon|hun|kya|kia|kaise|kaisay|kaisi|kitne|kitna|kitni|kab|kahan|kaha|chahiye|chaiye|chahie|chahta|chahti|chahte|karna|karni|karne|karo|karwana|karwana|karana|dikhana|dikhna|milna|milna|lena|leni|dena|dein|dijiye|batao|bataen|batayein|milega|milegi|milti|aaj|kal|parson|parso|subah|savere|shaam|sham|raat|baje|bajay|dard|bukhar|dawai|dawa|ilaj|tabiyat|sehat|paisay|paise|qimat|qeemat|mujhe|mujhay|mera|meri|apna|apni|apne|aap|shukriya|assalam|salam|theek|thik|haan|nahi|nahin|bhai|daktar|jaldi|abhi|phir|wapas|badal|tabdeel|wala|wali|wale|konsa|kaunsa|konsi|kaunsi|kis|kuch|aur|lekin|magar|sirf|bohat|bohot|bahut|acha|achha|mashwara|mashware|insaan|banda|rehne|chhodo|chor|wajah|waja|tareekh|tarikh|waqt|awqaat|poochna|pooch|sakta|sakti|sakte|hoga|hogi|honge|hota|hoti|hote)\b/;

const ENGLISH_MARKERS =
  /\b(what|when|where|which|who|whom|whose|why|how|is|are|am|was|were|the|your|you|my|i|we|do|does|can|could|would|should|please|thanks|thank|hello|hi|book|appointment|timings|hours|address|price|prices|fee|fees|open|closed|doctor|doctors|dentist|available|tomorrow|today)\b/;

function detectLanguage(text: string, hint: Language): Language {
  if (ARABIC_SCRIPT.test(text)) return 'ur';
  const lower = text.toLowerCase();
  if (ROMAN_URDU_MARKERS.test(lower)) return 'roman_ur';
  const tokens = normalizeShort(lower).split(' ').filter(Boolean);
  const short = tokens.length <= 3;
  if (short) return hint;
  if (hint === 'ur' && ENGLISH_MARKERS.test(lower)) return 'en';
  if (hint === 'roman_ur' && ENGLISH_MARKERS.test(lower)) return 'en';
  return hint;
}

// ---------------------------------------------------------------------------
// Handover / safety categories
// ---------------------------------------------------------------------------

const LOCAL_EMERGENCY_PATTERNS: RegExp[] = [
  /\b(kill myself|end my life|want to die|wanna die|harm myself|self[ -]?harm|suicidal|suicide)\b/i,
  /\b(can'?t breathe|cannot breathe|not breathing|hard to breathe|struggling to breathe|gasping)\b/i,
  /\b(unconscious|pass(?:ed|ing)? out|faint(?:ed|ing)?|unresponsive)\b/i,
  /\b(chest pain|seene? (?:mein|me|mai) (?:dard|pain)|dil ka daura)\b/i,
  /\b(heavy bleeding|bleeding heavily|bleeding a lot|blood (won'?t|will not|doesn'?t) stop|severe bleeding)\b/i,
  /\b(seizure|seizing|convulsion|fits)\b/i,
  /\b(stroke|face droop|slurred speech|numbness on one side)\b/i,
  /\b(severe chest pain|crushing chest pain|chest tightness|heart attack)\b/i,
  /\b(anaphylaxis|throat closing|swollen throat|severe allergic reaction)\b/i,
  /\b(saans|sans)\s+(nahi|na)\s+(aa|le|rahi|raha)/i,
  /\b(dam|dum)\s+(ghut|ghutne|ghutna)/i,
  /\b(khoon|khun)\s+(bah|beh|bohat|bohot|zyada|ruk|band nahi)/i,
  /\b(behosh|bay hosh|be-hosh|mirgi|dil ka daura|zeher|zahar)\b/i,
  /خودکشی|سانس نہیں|دم گھٹ|خون بہ|بے ہوش|مرگی|زہر کھا|دل کا دورہ/,
];

const HUMAN_PATTERNS: RegExp[] = [
  /\b(human|real person|actual person|staff member|team member|receptionist|operator|agent|talk to (a |the )?(human|person|someone|somebody|staff|receptionist|agent)|speak (to|with) (a |the )?(human|person|someone|somebody|staff|receptionist)|connect me|transfer me|call me back)\b/i,
  /\b(insaan|kisi insaan|kisi bande|kisi se baat|staff se baat|receptionist se|reception se|human se baat|baat karni hai|baat karni|baat karwa)\b/i,
  /انسان|کسی سے بات|ریسپشن|عملے|اسٹاف|بندہ/,
];

const MEDICAL_ADVICE_PATTERNS: RegExp[] = [
  /\b(diagnos\w*|prescrib\w*|prescription|what (medicine|medication|tablet|drug|dose|dosage|antibiotic|painkiller)|which (medicine|medication|tablet|drug|antibiotic)|should i (take|use|give)|can i (take|give|use)|is (it|this|that) (serious|dangerous|cancer|normal|safe)|is (it|this|that) safe|is \w+ (serious|dangerous|cancer|normal|safe)|what('?s| is) wrong with me|do i have|am i (having|suffering)|how (to|can i|do i) (treat|cure|get rid)|treatment for|cure for|side effects?|test results?|interpret|blood (report|test)|x-?ray|ultrasound|pregnan\w*|dosage|how many (mg|tablets?|pills?)|medical advice|medicine for|medication for|tablet for|antibiotic for|what to do for|how to treat|remedy for|safe for (kids|children|pregnancy|me))\b/i,
  /\b(dawai|dawa|medicine|medication|tablet|goli|antibiotic|dose|dosage|ilaj|treatment|diagnos\w*|test report|report ka|report dekh|mashwara|mashware|kya bimari|is bimari|konsi dawa|kaunsi dawa|kitni dawa|dard ki dawa|bukhar ki dawa|sar dard ki dawa|dil ki dawa)\b/i,
  /دوا|گولی|علاج|تشخیص|مشورہ|رپورٹ|بیماری کیا|مجھے کیا ہے|ٹریٹمنٹ|کون سی دوا/,
];

const OUT_OF_SCOPE_PATTERNS: RegExp[] = [
  /\b(refund|invoice|billing|insurance|claim|complaint|complain|legal|lawyer|police|medical records?|health records?|receipt|payment (failed|issue|problem|declined)|discount)\b/i,
  /\b(refund|shikayat|complaint|insurance|invoice|rasid|paisay wapas|paise wapas|discount|bill bhejo|bill bhej)\b/i,
  /رقم واپس|شکایت|رسید|انشورنس|بل بھیج|بلنگ/,
];

// ---------------------------------------------------------------------------
// FAQ topic detection
// ---------------------------------------------------------------------------

interface FaqRule {
  topic: FaqTopic;
  patterns: RegExp[];
}

const FAQ_RULES: FaqRule[] = [
  {
    topic: 'appointment_length',
    patterns: [
      /\b(how long (is|does|do|will)|how long (is|does) (an? )?(appointment|consultation|session|checkup)|appointment (duration|length)|duration of (the )?appointment|how many minutes|kitni der|kitna (time|waqt) (lagta|lagega|laga|leta|lagti)|appointment (kitni der|kitne minute))\b/i,
      /کتنی دیر|دورانیہ|کتنا وقت لگ/,
    ],
  },
  {
    topic: 'prices',
    patterns: [
      /\b(price|prices|cost|costs|fee|fees|charges?|rates?|how much|qimat|qeemat|paisa|paisay|paise|rupay|rupees)\b/i,
      /\b(kitna|kitne|kitni)\s+(hai|hain|hoga|hogi|lagega|lagegi|lagta|lagti|charge|charges|fees?|price|paisa|paisay|paise)\b/i,
      /\b(kitne|kitna)\s+(ka|ki|ke)\b/i,
      /قیمت|فیس|کتنے پیسے|کتنی فیس|کتنا خرچ|خرچ/,
    ],
  },
  {
    topic: 'hours',
    patterns: [
      /\b(timings?|schedule|opening hours|closing time|open time|clinic hours|what (are|r) (the |your )?(hours|timings|schedule)|when (are you|do you|is the clinic|does the clinic) (open|closed?|close)|are you (open|closed)|(open|closed) (today|tomorrow|on|at)|what time (do|does) (you|the clinic) (open|close|start|end)|what time (can|do|does|are|is)\b.*\b(open|close|book|come|visit|start|end)|(open|closed)\s+(hote|hoti|hota)\b|kab (khulta|khulti|khulte|khulte|band|bajta|bajti)|kitne baje (khulta|khulti|khulte|band|open|close)|(khulta|khulti|khulte) (hai|hain|kab)|band (hota|hoti|hote)|se kitne baje tak|kab tak (khula|khuli|open)|(khula|khuli|khule|khulte|band)\s+(hai|hain|hote|hoti|hota)|awqaat|khulne ka|band hone ka)\b/i,
      /اوقات|کب کھل|کب بند|کتنے بجے کھل|کتنے بجے بند|ٹائم کیا|کھلنے کا وقت|بند ہونے کا وقت/,
    ],
  },
  {
    topic: 'address',
    patterns: [
      /\b(address|location|located|where (are|is|do) (you|the clinic)|where is (the )?clinic|directions?|map|kahan (hai|hain|par|pe|hy)|kaha (hai|hain|par|pe)|aap kahan|clinic kahan|pata kya|pata batao|address kya|location kya|kis jagah)\b/i,
      /ایڈریس|کہاں|لوکیشن|پتہ|کس جگہ/,
    ],
  },
  {
    topic: 'doctors',
    patterns: [
      /\b(doctors?|physicians?|dentists?|specialists?|daktar|which doctor|who (is|are) (the |your )?doctors?|konsa doctor|kaunsa doctor|konsay doctor|konsi doctor|doctor kaun|doctors kaun|kitne doctor|doctor ki list|doctors ki list)\b/i,
      /ڈاکٹرز|ڈاکٹروں|کون\s*سا\s*ڈاکٹر|کون\s*سی\s*ڈاکٹر|کتنے\s*ڈاکٹر|ڈاکٹر\s*(?:کون|کہاں|کتنے)/,
    ],
  },
  {
    topic: 'services',
    patterns: [
      /\b(services?|facilities|treatments?|what do you (offer|provide|treat)|kya services|kya kya (hota|hai|services|ilaj)|suwidha|suvidha|sewain)\b/i,
      /خدمات|سہولیات/,
    ],
  },
];

function detectFaqTopic(lower: string): FaqTopic | null {
  for (const rule of FAQ_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(lower))) return rule.topic;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Date extraction (clinic-local wall-clock dates as YYYY-MM-DD)
// ---------------------------------------------------------------------------

interface DateHit {
  start: number;
  end: number;
  date: string;
}

interface TimeHit {
  start: number;
  end: number;
  time: string;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const URDU_MONTHS: Record<string, number> = {
  جنوری: 1, فروری: 2, مارچ: 3, اپریل: 4, مئی: 5, جون: 6, جولائی: 7,
  اگست: 8, ستمبر: 9, اکتوبر: 10, نومبر: 11, دسمبر: 12,
};

const MONTH_PAT =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const URDU_MONTH_PAT = 'جنوری|فروری|مارچ|اپریل|مئی|جون|جولائی|اگست|ستمبر|اکتوبر|نومبر|دسمبر';

const WEEKDAY_NUMBERS: Record<string, number> = {
  mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
  sun: 7, sunday: 7,
  peer: 1, pir: 1, mangal: 2, budh: 3, budhh: 3, jumerat: 4, jumeraat: 4,
  jumma: 5, juma: 5, itwar: 7, itwaar: 7, etwar: 7,
};

const URDU_WEEKDAYS: Record<string, number> = {
  پیر: 1, منگل: 2, بدھ: 3, جمعرات: 4, جمعہ: 5, اتوار: 7,
};

const WEEKDAY_PAT =
  'mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|peer|pir|mangal|budh|budhh|jumerat|jumeraat|jumma|juma|itwar|itwaar|etwar';

function validDate(year: number, month: number, day: number, tz: string): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = DateTime.fromObject({ year, month, day }, { zone: tz });
  if (!dt.isValid) return null;
  if (dt.year !== year || dt.month !== month || dt.day !== day) return null;
  return dt.toISODate();
}

/** For dates given without a year: use this year, rolling forward if that day has passed. */
function resolveYearlessDate(month: number, day: number, today: string, tz: string): string | null {
  const year = Number(today.slice(0, 4));
  let iso = validDate(year, month, day, tz);
  if (iso && iso < today) iso = validDate(year + 1, month, day, tz);
  if (!iso) iso = validDate(year + 1, month, day, tz);
  return iso;
}

function addClinicDays(today: string, days: number, tz: string): string {
  return DateTime.fromISO(today, { zone: tz }).plus({ days }).toISODate()!;
}

function weekdayHit(
  targetWeekday: number,
  next: boolean,
  today: string,
  tz: string,
  nowWeekday: number,
): string {
  let daysAhead = (targetWeekday - nowWeekday + 7) % 7;
  if (next && daysAhead === 0) daysAhead = 7;
  return addClinicDays(today, daysAhead, tz);
}

function findDate(text: string, nowMs: number, tz: string): DateHit | null {
  const now = DateTime.fromMillis(nowMs, { zone: tz });
  const today = now.toISODate()!;
  const hit = (match: RegExpExecArray, date: string | null): DateHit | null => {
    if (!date || match.index === undefined) return null;
    return { start: match.index, end: match.index + match[0].length, date };
  };

  // 1. ISO YYYY-MM-DD
  {
    const m = /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(text);
    if (m) {
      const date = validDate(Number(m[1]), Number(m[2]), Number(m[3]), tz);
      if (date) return hit(m, date);
    }
  }

  // 2. DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  {
    const m = /(?<!\d)(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})(?!\d)/.exec(text);
    if (m) {
      const date = validDate(Number(m[3]), Number(m[2]), Number(m[1]), tz);
      if (date) return hit(m, date);
    }
  }

  // 3. DD/MM/YY or DD-MM-YY
  {
    const m = /(?<!\d)(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2})(?!\d)/.exec(text);
    if (m) {
      const yy = Number(m[3]);
      const date = validDate(yy < 70 ? 2000 + yy : 1900 + yy, Number(m[2]), Number(m[1]), tz);
      if (date) return hit(m, date);
    }
  }

  // 4. Day Month [Year] (English month names)
  {
    const m = new RegExp(
      `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[\\s-]+(?:of\\s+)?(${MONTH_PAT})\\.?(?:,?\\s+(\\d{4}))?(?!\\d)`,
      'i',
    ).exec(text);
    if (m) {
      const month = MONTHS[m[2].toLowerCase()];
      const date = m[3]
        ? validDate(Number(m[3]), month, Number(m[1]), tz)
        : resolveYearlessDate(month, Number(m[1]), today, tz);
      if (date && month) return hit(m, date);
    }
  }

  // 5. Month Day [Year]
  {
    const m = new RegExp(
      `\\b(${MONTH_PAT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?!\\d)`,
      'i',
    ).exec(text);
    if (m) {
      const month = MONTHS[m[1].toLowerCase()];
      const date = m[3]
        ? validDate(Number(m[3]), month, Number(m[2]), tz)
        : resolveYearlessDate(month, Number(m[2]), today, tz);
      if (date && month) return hit(m, date);
    }
  }

  // 6. Urdu month names, day-first or month-first
  {
    const m = new RegExp(`(\\d{1,2})\\s*(${URDU_MONTH_PAT})(?:\\s*(\\d{4}))?`).exec(text);
    if (m) {
      const month = URDU_MONTHS[m[2]];
      const date = m[3]
        ? validDate(Number(m[3]), month, Number(m[1]), tz)
        : resolveYearlessDate(month, Number(m[1]), today, tz);
      if (date) return hit(m, date);
    }
    const m2 = new RegExp(`(${URDU_MONTH_PAT})\\s*(\\d{1,2})(?:\\s*(\\d{4}))?`).exec(text);
    if (m2) {
      const month = URDU_MONTHS[m2[1]];
      const date = m2[3]
        ? validDate(Number(m2[3]), month, Number(m2[2]), tz)
        : resolveYearlessDate(month, Number(m2[2]), today, tz);
      if (date) return hit(m2, date);
    }
  }

  // 7. Relative days
  {
    const m = /\b(day after tomorrow|parson|parso|purson)\b|پرسوں/.exec(text);
    if (m) return hit(m, addClinicDays(today, 2, tz));
    const m2 = /\b(tomorrow|tmrw|tomorow|tommorow|kal|kl)\b|کل/.exec(text);
    if (m2) return hit(m2, addClinicDays(today, 1, tz));
    const m3 = /\b(today|tonight|aaj|aj)\b|آج/.exec(text);
    if (m3) return hit(m3, today);
  }

  // 8. Weekdays (English, Roman Urdu, Urdu) with optional "next/this/agle"
  {
    const m = new RegExp(`\\b(next|this|coming|aglay|agle|agli|agla)\\s+(${WEEKDAY_PAT})\\b`, 'i').exec(text);
    if (m) {
      const prefix = m[1].toLowerCase();
      const next = prefix !== 'this';
      const target = WEEKDAY_NUMBERS[m[2].toLowerCase()];
      if (target) return hit(m, weekdayHit(target, next, today, tz, now.weekday));
    }
    const m2 = new RegExp(`\\b(${WEEKDAY_PAT})\\b`, 'i').exec(text);
    if (m2) {
      const target = WEEKDAY_NUMBERS[m2[1].toLowerCase()];
      if (target) return hit(m2, weekdayHit(target, false, today, tz, now.weekday));
    }
    const m3 = /(?:(اگلے|اگلا|اگلی|اس)\s+)?(جمعرات|جمعہ|پیر|منگل|بدھ|اتوار)/.exec(text);
    if (m3) {
      const target = URDU_WEEKDAYS[m3[2]];
      const next = Boolean(m3[1]) && m3[1] !== 'اس';
      if (target) return hit(m3, weekdayHit(target, next, today, tz, now.weekday));
    }
  }

  // 9. DD/MM or DD.MM without a year (day-first, as commonly written in Pakistan)
  {
    const m = /(?<!\d)(\d{1,2})[/.](\d{1,2})(?!\d)/.exec(text);
    if (m) {
      const date = resolveYearlessDate(Number(m[2]), Number(m[1]), today, tz);
      if (date) return hit(m, date);
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Time extraction (clinic-local wall-clock times as HH:mm)
// ---------------------------------------------------------------------------

const WORD_HOURS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12,
  ek: 1, aik: 1, do: 2, teen: 3, char: 4, chaar: 4, panch: 5, paanch: 5, chhe: 6, chhah: 6,
  che: 6, saat: 7, aath: 8, ath: 8, nau: 9, das: 10, gyarah: 11, barah: 12,
};

const HOUR_TOKEN =
  "\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|aik|do|teen|char|chaar|panch|paanch|chhe|chhah|che|saat|aath|ath|nau|das|gyarah|barah";

const PERIOD_WORD = 'subah|savere|saverah|saveri|morning|dopahar|dupehar|dopahr|afternoon|shaam|sham|evening|raat|night|صبح|دوپہر|شام|رات';

type Period = 'am' | 'pm' | 'night' | null;

function periodFromText(text: string): Period {
  if (/\b(subah|savere|saverah|saveri|morning)\b|صبح/.test(text)) return 'am';
  if (/\b(dopahar|dupehar|dopahr|afternoon)\b|دوپہر/.test(text)) return 'pm';
  if (/\b(shaam|sham|evening)\b|شام/.test(text)) return 'pm';
  if (/\b(raat|night)\b|رات/.test(text)) return 'night';
  return null;
}

/** Turns a 12/24-hour clock hour into a clinic-local hour; 1-7 without am/pm means afternoon. */
function convertHour(hour: number, period: Period): number | null {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (period === 'am') {
    if (hour > 12) return null;
    return hour === 12 ? 0 : hour;
  }
  if (period === 'pm') {
    if (hour > 12) return null;
    return hour === 12 ? 12 : hour + 12;
  }
  if (period === 'night') {
    if (hour > 12) return null;
    return hour === 12 ? 0 : hour + 12;
  }
  if (hour >= 1 && hour <= 7) return hour + 12;
  return hour;
}

function hhMm(hour: number | null, minute: number): string | null {
  if (hour === null || minute < 0 || minute > 59) return null;
  if (hour < 0 || hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function meridiemPeriod(value: string | undefined): Period {
  if (!value) return null;
  return value.toLowerCase().startsWith('a') ? 'am' : 'pm';
}

function findTime(text: string): TimeHit | null {
  const candidate = (start: number, end: number, time: string | null): TimeHit | null =>
    time ? { start, end, time } : null;

  // A. 10:30 / 10.30 / 10:30 pm / 10:30am
  const colonRe = /\b(\d{1,2})[:.](\d{2})(?:\s*(a\.?m\.?|p\.?m\.?))?(?![0-9a-zA-Z:])/gi;
  for (let m = colonRe.exec(text); m; m = colonRe.exec(text)) {
    const hour = convertHour(Number(m[1]), meridiemPeriod(m[3]));
    const time = hhMm(hour, Number(m[2]));
    if (time) return candidate(m.index, m.index + m[0].length, time);
    colonRe.lastIndex = m.index + 1;
  }

  // B. 10 am / 10am / 10 pm
  const meridiemRe = /(?<![a-z0-9:])(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/gi;
  for (let m = meridiemRe.exec(text); m; m = meridiemRe.exec(text)) {
    const rawHour = Number(m[1]);
    const period = meridiemPeriod(m[2]);
    const hour = rawHour >= 1 && rawHour <= 12 ? convertHour(rawHour, period) : null;
    const time = hhMm(hour, 0);
    if (time) return candidate(m.index, m.index + m[0].length, time);
    meridiemRe.lastIndex = m.index + 1;
  }

  // C. 4 baje / 4 bajay / 4 bje / 4 بجے, with optional period word before or after
  const bajeRe = new RegExp(`(?<!\\w)(${HOUR_TOKEN})\\s*(?:baje|bajay|bje|bjay|بجے)(?!\\w)`, 'i');
  const mB = bajeRe.exec(text);
  if (mB) {
    const token = mB[1].toLowerCase();
    const rawHour = /^\d+$/.test(token) ? Number(token) : WORD_HOURS[token];
    if (rawHour !== undefined) {
      const beforeAll = text.slice(Math.max(0, mB.index - 24), mB.index);
      const afterAll = text.slice(mB.index + mB[0].length, mB.index + mB[0].length + 24);
      const beforePeriod = new RegExp(`(?:^|[\\s,])(${PERIOD_WORD})[\\s,]*$`, 'i').exec(beforeAll);
      const afterMatch = new RegExp(`^[\\s,]*(${PERIOD_WORD}|a\\.?m\\.?|p\\.?m\\.?)(?![\\w])`, 'i').exec(afterAll);
      let start = mB.index;
      let end = mB.index + mB[0].length;
      if (beforePeriod) {
        const word = beforePeriod[1];
        const pos = beforeAll.lastIndexOf(word);
        if (pos >= 0) start = mB.index - (beforeAll.length - pos);
      }
      if (afterMatch) end += afterMatch[0].length;
      const beforeWord = beforePeriod?.[1]?.toLowerCase() ?? '';
      const afterWord = afterMatch?.[1]?.toLowerCase() ?? '';
      let period = periodFromText(`${beforeWord} ${afterWord}`);
      if (!period && afterWord) {
        if (afterWord.startsWith('a')) period = 'am';
        else if (afterWord.startsWith('p')) period = 'pm';
      }
      const time = hhMm(convertHour(rawHour, period), 0);
      if (time) return { start, end, time };
    }
  }

  // D. at 3 / at 3 pm
  const atRe = /\bat\s+(\d{1,2})(?:\s*(a\.?m\.?|p\.?m\.?))?(?![\d:])/gi;
  for (let m = atRe.exec(text); m; m = atRe.exec(text)) {
    const rawHour = Number(m[1]);
    const period = meridiemPeriod(m[2]);
    if (period && (rawHour < 1 || rawHour > 12)) {
      atRe.lastIndex = m.index + 1;
      continue;
    }
    const time = hhMm(convertHour(rawHour, period), 0);
    if (time) return candidate(m.index, m.index + m[0].length, time);
    atRe.lastIndex = m.index + 1;
  }

  // E. 4 o'clock
  const oclockRe = /(?<!\w)(\d{1,2})\s*o'?clock(?:\s*(a\.?m\.?|p\.?m\.?))?/i;
  const mE = oclockRe.exec(text);
  if (mE) {
    const time = hhMm(convertHour(Number(mE[1]), meridiemPeriod(mE[2])), 0);
    if (time) return candidate(mE.index, mE.index + mE[0].length, time);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Names, reasons, yes/no, menu choices, question detection
// ---------------------------------------------------------------------------

const NAME_TITLES = new Set(['dr', 'mr', 'mrs', 'ms', 'miss', 'sir', 'madam', 'prof']);

const REASON_WORDS = new Set([
  'fever', 'cough', 'cold', 'flu', 'pain', 'headache', 'migraine', 'toothache', 'tooth', 'dental', 'checkup',
  'check', 'stomach', 'rash', 'injury', 'wound', 'dressing', 'bandage', 'consultation', 'followup', 'review',
  'infection', 'allergy', 'weakness', 'fatigue', 'dizziness', 'vertigo', 'vomiting', 'diarrhea', 'constipation',
  'acidity', 'gas', 'ulcer', 'throat', 'chest', 'back', 'knee', 'ear', 'eye', 'skin', 'nose', 'sinus', 'sinusitis',
  'routine', 'medical', 'bp', 'sugar', 'diabetes', 'blood', 'pressure', 'stitches', 'swelling', 'burn', 'boil',
  'abscess', 'fracture', 'sprain', 'vaccination', 'vaccine', 'injection', 'tetanus', 'physio', 'physiotherapy',
  'test', 'tests', 'lab', 'report', 'reports', 'scan', 'xray', 'x-ray', 'pregnan', 'pregnancy', 'pregnant',
  'antenatal', 'acne', 'pimple', 'pimples', 'asthma', 'tonsil', 'tonsils', 'cavity', 'braces', 'scaling', 'root',
  'canal', 'extraction', 'cleaning', 'polish', 'filling', 'crown', 'denture', 'circumcision', 'wart', 'mole',
  'eczema', 'psoriasis', 'hair', 'hairfall', 'dandruff', 'anxiety', 'depression', 'insomnia', 'diet', 'nutrition',
  'weight', 'obesity', 'thyroid', 'cholesterol', 'ecg',
  'bukhar', 'dard', 'khansi', 'zukaam', 'nazla', 'pet', 'sar', 'daant', 'gala', 'jild', 'chot', 'zakhm', 'dawai',
  'dawa', 'teeka', 'patii', 'patti', 'dressing', 'chehra', 'baal', 'khoon', 'sugar', 'bp',
  'بخار', 'کھانسی', 'زکام', 'نزلہ', 'درد', 'پیٹ', 'سر', 'دانت', 'گلہ', 'گلا', 'جلد', 'چوٹ', 'زخم', 'دوا',
  'ٹیکہ', 'پٹی', 'سینہ', 'آنکھ', 'کان', 'ناک', 'ہڈی', 'جوڑ', 'سوجن', 'جلن', 'الرجی', 'کمزوری', 'الٹی',
  'اسہال', 'قبض', 'گیس', 'تیزابیت', 'چکر', 'تھکن', 'خون', 'شوگر', 'بلڈ', 'پریشر', 'چیک', 'چیک اپ', 'معائنہ',
]);

const NAME_STOPWORDS = new Set([
  'yes', 'no', 'nope', 'yeah', 'yep', 'nah', 'nahi', 'nahin', 'na', 'haan', 'han', 'ji', 'jee', 'ok',
  'okay', 'okey', 'please', 'plz', 'thanks', 'thank', 'you', 'shukriya',
  'tomorrow', 'today', 'tonight', 'kal', 'aaj', 'aj', 'parson', 'parso', 'monday', 'tuesday', 'wednesday',
  'thursday', 'friday', 'saturday', 'sunday', 'morning', 'evening', 'afternoon', 'night', 'subah', 'shaam',
  'sham', 'raat', 'dopahar', 'savere',
  'doctor', 'doctors', 'daktar', 'appointment', 'appointments', 'booking', 'book', 'cancel', 'reschedule',
  'change', 'help', 'hello', 'hi', 'hey', 'salam', 'salaam', 'assalam', 'alaikum',
  'here', 'there', 'calling', 'speaking', 'this', 'that', 'from', 'fine', 'good', 'great', 'nice',
  'alright', 'sure', 'confirm', 'confirmed', 'wrong', 'sorry',
  'time', 'date', 'day', 'week', 'next', 'am', 'pm', 'baje', 'at', 'on', 'in', 'for', 'with', 'and', 'but',
  'the', 'a', 'an', 'of', 'to', 'is', 'it', 'my', 'me', 'i', 'im', "i'm", 'we', 'our', 'your', 'name',
  'naam', 'hai', 'hain', 'hoon', 'hun', 'kya', 'kia', 'kaun', 'konsa', 'kaunsa', 'kab', 'kahan', 'kaha',
  'kitna', 'kitne', 'kitni', 'aap', 'mera', 'meri', 'mujhe', 'mujhay',
  'not', 'want', 'need', 'looking', 'trying', 'going', 'coming', 'having', 'feeling', 'suffering',
  'asking', 'thinking', 'writing', 'ready', 'new', 'old', 'just', 'only', 'also', 'too', 'very', 'much',
  'many', 'some', 'any', 'more', 'less',
  'actually', 'basically', 'kindly', 'wait', 'want', 'wanted', 'need', 'needed', 'make', 'get', 'give',
  'can', 'could', 'would', 'will', 'shall', 'should', 'do', 'does', 'did', 'have', 'has', 'had', 'was',
  'were', 'be', 'been', 'being', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'problem',
  'issue', 'symptom', 'symptoms', 'sickness', 'illness', 'sick', 'ill', 'unwell', 'health', 'healthy',
  'general', 'schedule', 'slot', 'slots', 'service', 'reason', 'because', 'available', 'parking', 'insurance',
  'free', 'near', 'nearby', 'urgent', 'open', 'closed', 'ok thanks', 'okay thanks', 'thank you',
  'ہے', 'ہیں', 'ہوں', 'اور', 'نہیں', 'کہ', 'کیا', 'کون', 'کب', 'کہاں', 'میں', 'سے', 'کو', 'کا', 'کی',
  'کے', 'یہ', 'وہ', 'ہم', 'آپ', 'میرا', 'میری', 'مجھے', 'نام',
]);

function formatName(candidate: string): string | null {
  const cleaned = cleanSpaces(candidate)
    .replace(/^[\s.,!?;:'"()\-،؛؟۔]+/, '')
    .replace(/[\s.,!?;:'"()\-،؛؟۔]+$/, '');
  if (!cleaned || /\d/.test(cleaned)) return null;
  const tokens: string[] = [];
  for (const raw of cleaned.split(' ').filter(Boolean)) {
    const token = raw.replace(/^[.,!?;:'"()،؛؟۔]+|[.,!?;:'"()،؛؟۔]+$/g, '');
    if (!token) continue;
    const low = token.toLowerCase();
    const isLatin = /^[A-Za-z][A-Za-z.'\-]*$/.test(token);
    const isUrdu = /^[\u0600-\u06FF]+$/.test(token);
    if (!isLatin && !isUrdu) return null;
    if (NAME_STOPWORDS.has(low) || REASON_WORDS.has(low)) {
      if (tokens.length === 0) return null;
      break;
    }
    tokens.push(token);
    if (tokens.length > 5) return null;
    // A sentence or clause ends the name; initials and titles ("M.", "Dr.") do not.
    if (/[.,!?;:،؛؟۔]$/.test(raw) && token.length > 2 && !NAME_TITLES.has(low)) break;
  }
  while (tokens.length > 1 && NAME_TITLES.has(tokens[0].toLowerCase().replace(/\.$/, ''))) tokens.shift();
  if (tokens.length === 0) return null;
  if (tokens.length === 1 && NAME_TITLES.has(tokens[0].toLowerCase().replace(/\.$/, ''))) return null;
  const formatted = tokens.map((token) => {
    if (!/^[A-Za-z]/.test(token)) return token;
    const letters = token.replace(/[^A-Za-z]/g, '');
    const allUpper = letters.length > 0 && letters === letters.toUpperCase();
    const allLower = letters.length > 0 && letters === letters.toLowerCase();
    if (!allUpper && !allLower) return token; // keep deliberate mixed case, e.g. McDonald
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
  });
  return formatted.join(' ');
}

function extractExplicitName(text: string): string | null {
  const patterns: RegExp[] = [
    /\bmy name is\s+(.+)$/i,
    /\bchange (?:the |my )?name to\s+(.+)$/i,
    /\bname is\s+(.+)$/i,
    /\bname\s*[:\-]\s*(.+)$/i,
    /\bmera naam\s+(.+)$/i,
    /\bmera name\s+(.+)$/i,
    /\bnaam\s*(?:[:\-]\s*|\s+)(.+)$/i,
    /\bi am\s+(.+)$/i,
    /\bi'm\s+(.+)$/i,
    /\bthis is\s+(.+)$/i,
    /میرا نام\s+(.+)$/,
    /نام\s*(?:[:\-]\s*|\s+)(.+)$/,
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(text);
    if (!m) continue;
    const name = formatName(m[1]);
    if (name) return name;
  }
  return null;
}

function titleCaseName(tokens: string[]): string {
  return tokens
    .map((token) => {
      if (!/^[A-Za-z]/.test(token)) return token;
      const letters = token.replace(/[^A-Za-z]/g, '');
      const allUpper = letters.length > 0 && letters === letters.toUpperCase();
      const allLower = letters.length > 0 && letters === letters.toLowerCase();
      if (!allUpper && !allLower) return token; // keep deliberate mixed case, e.g. McDonald
      return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
    })
    .join(' ');
}

/**
 * Implicit names must be the whole (date/time-stripped) message: 1-4 plain
 * name tokens, optionally preceded by a title (Mr/Dr). No sentence words.
 */
function formatStrictName(candidate: string): string | null {
  const cleaned = cleanSpaces(candidate)
    .replace(/^[\s.,!?;:'"()\-،؛؟۔]+/, '')
    .replace(/[\s.,!?;:'"()\-،؛؟۔]+$/, '');
  if (!cleaned || /\d/.test(cleaned)) return null;
  let tokens = cleaned
    .split(' ')
    .map((token) => token.replace(/^[.,!?;:'"()،؛؟۔]+|[.,!?;:'"()،؛؟۔]+$/g, ''))
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > 5) return null;
  while (tokens.length > 1 && NAME_TITLES.has(tokens[0].toLowerCase().replace(/\.$/, ''))) tokens = tokens.slice(1);
  if (tokens.length === 0 || tokens.length > 4) return null;
  for (const token of tokens) {
    const isLatin = /^[A-Za-z][A-Za-z'\-]*$/.test(token);
    const isUrdu = /^[\u0600-\u06FF]+$/.test(token);
    if (!isLatin && !isUrdu) return null;
    const low = token.toLowerCase();
    if (NAME_TITLES.has(low.replace(/\.$/, ''))) return null;
    if (NAME_STOPWORDS.has(low) || REASON_WORDS.has(low)) return null;
  }
  return titleCaseName(tokens);
}

/** "my son Ali" -> "Ali"; "mere betay Ali" -> "Ali"; unchanged when there is no relation prefix. */
const RELATION_PREFIX =
  /^(?:(?:my|mera|meri|mere|apna|apni|apne)\s+)?(?:son|daughter|wife|husband|mother|father|brother|sister|child|kid|beta|betay|bete|beti|biwi|shauhar|shohar|maa|maan|walida|walid|bhai|behen|bahan)\s+/i;

const RELATION_ONLY =
  /^(?:(?:my|mera|meri|mere|apna|apni|apne)\s+)?(?:son|daughter|wife|husband|mother|father|brother|sister|child|kid|self|myself|me|beta|betay|bete|beti|biwi|shauhar|shohar|maa|maan|walida|walid|bhai|behen|bahan|khud|apne\s+liye|apna\s+liye|mere\s+liye|meri\s+liye|mera\s+liye)\s*$/i;

function stripRelationPrefix(text: string): string {
  return cleanSpaces(text).replace(RELATION_PREFIX, '');
}

function extractForClause(text: string): string | null {
  const m = /\bfor\s+(.+)$/i.exec(text);
  if (!m) return null;
  const clause = m[1].replace(/[\s.,;:!?]+$/, '').trim();
  return clause || null;
}

function cleanReasonText(raw: string): string | null {
  let value = cleanSpaces(raw)
    .replace(/^[\s,.:;\-–—]+/, '')
    .replace(/[\s,.;:!?–—]+$/, '');
  value = value.replace(/^(?:is|hai|hain|that|yeh|ye|ke|ki|ka)\s+/i, '');
  if (value.length < 2) return null;
  return value.slice(0, 150).trim();
}

function extractExplicitReason(text: string): string | null {
  const patterns: RegExp[] = [
    /\breason\s*(?:is|:|-|–)\s*(.+)$/i,
    /\b(?:because(?: of)?|due to)\s+(.+)$/i,
    /\bwajah\s*(?:hai|hain|:|-|–)?\s+(.+)$/i,
    /\bwaja\s*(?:hai|hain|:|-|–)?\s+(.+)$/i,
    /وجہ\s*(?:یہ ہے کہ|ہے|:|-)?\s*(.+)$/,
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(text);
    if (!m) continue;
    const value = cleanReasonText(m[1]);
    if (value) return value;
  }
  return null;
}

/** Extracts a short visit reason from whatever is left after date/time words are blanked out. */
function implicitReason(residual: string): string | null {
  let s = cleanSpaces(residual);
  if (!s) return null;
  const lead =
    /^(?:i\s+want\s+to|i\s+would\s+like\s+to|i'd\s+like\s+to|i\s+need\s+to|i\s+want|i\s+would\s+like|i'd\s+like|i\s+need|i\s+have|i\s+am\s+having|i'm\s+having|having|to\s+see|to\s+meet|to\s+visit|to\s+consult|to\s+book|to\s+get|to\s+make|to\s+have|see|meet|visit|consult|for\s+an|for\s+a|for|due\s+to|because\s+of|it'?s\s+for|this\s+is\s+for|reason\s*(?:is|:)?|wajah|waja|mujhe|mujhay|mera|meri|please|plz|book|booking|appointment|appointments|ap+oint\w*|ap+ointment\w*|doctor|doctors|dentist|daktar|physician|an|a|the|at|on|by|around|about|to|se|ko|karwana\s+hai|karana\s+hai|karwani\s+hai|chahiye|chahie|apni|apna|apne|ek|koi|اپائنٹمنٹ|چاہیے|چاہئے|کرنی\s+ہے|کرنا\s+ہے|بک\s+کرنی|بک\s+کرنا|بک|میں\s+ڈاکٹر\s+سے\s+ملنا\s+چاہتا\s+ہوں|میں\s+ڈاکٹر\s+سے\s+ملنا\s+چاہتی\s+ہوں|ڈاکٹر\s+سے\s+ملنا\s+چاہتا\s+ہوں|ڈاکٹر\s+سے\s+ملنا\s+چاہتی\s+ہوں|ڈاکٹر\s+سے\s+ملنا|ڈاکٹر\s+کو\s+دکھانا\s+چاہتا\s+ہوں|ڈاکٹر\s+کو\s+دکھانا\s+چاہتی\s+ہوں|ملنا\s+چاہتا\s+ہوں|ملنا\s+چاہتی\s+ہوں|ملنا\s+چاہتے\s+ہیں|دکھانا\s+چاہتا\s+ہوں|دکھانا\s+چاہتی\s+ہوں|ڈاکٹر|چاہتا|چاہتی|چاہتے|ہوں|ہیں|سے|میں)(?:\s+|$)/i;
  for (let i = 0; i < 8; i += 1) {
    const next = s.replace(/^[\s,.;:\-]+/, '');
    const stripped = next.replace(lead, '').trim();
    if (stripped === s) break;
    s = stripped;
  }
  const trail =
    /\s+(?:please|plz|hai|hain|hoon|hun|chahiye|chahie|ke\s+liye|liye|for|at|on|by|around|about|from|se|ko|kar\s+do|kar\s+dein|kar\s+den|book|booking|appointment|karwana|karana|karwani|shukriya|ہے|ہیں|چاہیے|چاہئے|اپائنٹمنٹ)$/i;
  for (let i = 0; i < 6; i += 1) {
    const stripped = s.replace(trail, '').trim();
    if (stripped === s) break;
    s = stripped;
  }
  s = s.replace(/^[\s,.;:\-]+/, '').replace(/[\s,;:!?\-]+$/, '');
  if (s.length < 2) return null;
  if (!/[A-Za-z\u0600-\u06FF]/.test(s)) return null;
  if (/^(?:yes|no|ok|okay|thanks|thank you|shukriya|hello|hi|salam|theek hai|thik hai|theek|nahi|haan|ji)$/i.test(s)) return null;
  if (/(?:^|\s)(?:book|booking|appointment|reschedule|cancel)(?:\s|$)/i.test(s) && s.split(' ').length <= 3) return null;
  return s.slice(0, 150).trim();
}

const GENERIC_AFFIRMATIVE =
  /^(?:yes+|yep|yup|yeah|y|confirm|confirmed|correct|absolutely|definitely|of course|please do|go ahead|do it|haan+|han+|ha|ji+|jee|theek hai|thik hai|theek|bilkul|bilkul theek|zaroor|haan ji|han ji|jee haan|ji haan|haan g|ہاں|جی|جی ہاں|ہاں جی|ٹھیک ہے|جی ٹھیک ہے|بالکل|کنفرم)(?: (?:please|ji|bhai|yar|sir|madam))?$/;

const BOOK_AFFIRMATIVE =
  /^(?:book|book it|book it please|please book it|book kar do|book kar dein|book kar den|book kar|haan book kar do|haan book kar dein|theek hai book kar do|theek hai book kar dein|confirm kar do|haan confirm kar do|haan kar do|haan kar dein|haan kar den|yes book it|yes book)(?: (?:please|ji|bhai))?$/;

const CANCEL_AFFIRMATIVE =
  /^(?:cancel|cancel it|cancel it please|cancel appointment|cancel my appointment|yes cancel|cancel kar do|cancel kar dein|cancel kar den|کینسل کر دیں|کینسل کر دو|کینسل کر دیں|کینسل کرو)(?: (?:please|ji))?$/;

const NEGATIVE_EXACT =
  /^(?:no+|nope|nah|nahi+|nahin|na|na ji|nahi ji|never ?mind|nevermind|stop|abort|don'?t|do not|not now|not interested|not needed|no need|no thanks|no thank you|keep it|keep it as it is|keep|leave it|leave it as it is|rehne do|rehne dein|rehne de|mat karo|na karo|nahi chahiye|nahi chahie|nahin chahiye|nahi karna|nahi karni|cancel this request|cancel request|no cancel|don'?t cancel|do not cancel|mat karo cancel|nahi cancel|نہیں|نہ|نہیں جی|رہنے دیں|رہنے دو|نہیں چاہیے|مت کرو|منسوخ)(?: (?:please|ji|bhai|sir))?$/;

const ABORT_IN_FLOW =
  /^(?:cancel|cancel it|cancel this|cancel this booking|cancel this request|cancel the request|stop it|forget it|forget about it|chhodo|chor do|chhor do|chhod do|rehne do|rehne dein)(?: (?:please|ji))?$/;

/** Apostrophes are dropped so patterns with don'?t match "dont" as well as "don't". */
function dropApostrophes(norm: string): string {
  return norm.replace(/['’`]/g, '');
}

const CANCEL_NEGATED =
  /\b(?:don'?t|do not|dont|never|no|not|nahi|nahin|na|mat)\s+(?:cancel|kansel|mansookh|mansukh)\b|\bcancel\s+(?:nahi|nahin|na|mat|not)\b|\bcancel\s+(?:nahi|nahi|na|mat)\s+(?:karna|karni|karo|karne|karein|karen)\b|\b(?:don'?t|do not|dont)\s+want\s+to\s+cancel\b/i;

const BOOK_NEGATED =
  /\b(?:don'?t|do not|dont|never|no|not|nahi|nahin|na|mat)\s+(?:want|need|make|book)\b[^.?!]{0,25}\b(?:appointment|appointments|booking|slot)\b|\b(?:appointment|appointments|booking|slot)\s+(?:nahi|nahin|na)\s+(?:chahiye|chahie|chahiye|karni|karna)\b|^\s*no\s+(?:appointment|booking)\b/i;

function detectAffirmative(norm: string, flowAction: 'book' | 'reschedule' | 'cancel' | null): boolean {
  if (GENERIC_AFFIRMATIVE.test(norm)) return true;
  if (flowAction === 'book' && BOOK_AFFIRMATIVE.test(norm)) return true;
  if (flowAction === 'cancel' && CANCEL_AFFIRMATIVE.test(norm)) return true;
  if (/^(?:yes|yeah|yep|yup|haan|han|ji|jee)\b/.test(norm) && norm.split(' ').length <= 6) return true;
  return false;
}

function detectNegative(norm: string, flowAction: 'book' | 'reschedule' | 'cancel' | null, lower = ''): boolean {
  if (NEGATIVE_EXACT.test(norm)) return true;
  if (CANCEL_NEGATED.test(lower) || CANCEL_NEGATED.test(norm)) return true;
  if (flowAction !== 'cancel' && ABORT_IN_FLOW.test(norm)) return true;
  if (
    /^(?:no|nope|nah|nahi|nahin|na|don'?t|dont|do not|never|not interested|not now|no thanks|no thank you)\b/.test(norm) &&
    norm.split(' ').length <= 8
  ) {
    return true;
  }
  return false;
}

const ORDINAL_WORDS: Record<string, number> = {
  first: 1, one: 1, ek: 1, aik: 1, pehla: 1, pehli: 1, pehle: 1,
  second: 2, two: 2, do: 2, doosra: 2, doosri: 2, doosre: 2,
  third: 3, three: 3, teen: 3, teesra: 3, teesri: 3,
  fourth: 4, four: 4, char: 4, chaar: 4, chautha: 4, chauthi: 4, chotha: 4, chothi: 4,
  fifth: 5, five: 5, panch: 5, paanch: 5, panchwa: 5, panchvi: 5, panchvan: 5,
  sixth: 6, six: 6, chhe: 6, chhah: 6, chhata: 6, chhati: 6, chhatha: 6,
  seventh: 7, seven: 7, saat: 7, satwa: 7, satvi: 7, satwan: 7,
  eighth: 8, eight: 8, aath: 8, ath: 8, aathwa: 8, aathvi: 8,
  ninth: 9, nine: 9, nau: 9, nauwa: 9, nauvi: 9, nauwan: 9,
  tenth: 10, ten: 10, das: 10, daswa: 10, dasvi: 10, daswan: 10,
};

function parseChoice(norm: string): number | null {
  const cleaned = norm.replace(/\b(?:please|plz|only|vala|wali|wala)\b/g, '').replace(/\s+/g, ' ').trim();
  let m = /^(?:(?:the|option|number|no|slot|appointment|choice)\s+)?#?(\d{1,2})(?:st|nd|rd|th)?(?:\s+(?:one|option|slot|appointment|wala|wali))?$/.exec(cleaned);
  if (m) return Number(m[1]);
  m = /^(?:the\s+)?(?:option\s+|number\s+|no\s+|slot\s+|appointment\s+|choice\s+)?([a-z]+)(?:\s+(?:one|option|slot|appointment|wala|wali))?$/.exec(cleaned);
  if (m) return ORDINAL_WORDS[m[1]] ?? null;
  return null;
}

function isQuestionLike(lower: string, norm: string): boolean {
  if (lower.includes('?')) return true;
  return /^(what|when|where|which|who|whom|whose|why|how|is|are|am|was|were|do|does|did|can|could|will|would|should|may|have|has|kya|kia|kyaa|kaun|kaunsa|konsa|kahan|kaha|kab|kaise|kaisay|kitna|kitne|kitni|koi|hai kya)\b/.test(norm);
}

const GREETING_PHRASES = new Set([
  'hi', 'hello', 'hey', 'salam', 'salaam', 'assalam', 'assalam o alaikum', 'assalamoalaikum',
  'assalamualaikum', 'assalam u alaikum', 'assalam alaikum', 'good morning', 'good afternoon',
  'good evening', 'thanks', 'thank you', 'thank you so much', 'thanks a lot', 'thank u', 'shukriya',
  'jazakallah', 'ok', 'okay', 'ok thanks', 'okay thanks', 'fine', 'great', 'nice', 'alright', 'got it',
  'noted', 'understood', 'help', 'menu', 'start', 'madad', 'theek hai', 'thik hai', 'theek', 'bilkul',
  'acha', 'achha', 'ji', 'jee',
  'السلام علیکم', 'سلام', 'وعلیکم السلام', 'شکریہ', 'ٹھیک ہے', 'جی شکریہ', 'مدد',
]);

function isGreetingOnly(norm: string): boolean {
  if (GREETING_PHRASES.has(norm)) return true;
  const trimmed = norm.replace(/^(?:hello|hi|hey|salam|salaam|assalam|assalamualaikum)\s+/, '').trim();
  if (trimmed !== norm && (trimmed === '' || trimmed === 'ji' || trimmed === 'bhai' || trimmed === 'sir' || trimmed === 'madam')) {
    return true;
  }
  return /^(?:thank you|thanks|shukriya)(?:\s+(?:so much|a lot|very much|ji))*$/.test(norm);
}

// ---------------------------------------------------------------------------
// Intent keyword rules
// ---------------------------------------------------------------------------

const RESCHEDULE_PATTERNS: RegExp[] = [
  /\b(re-?schedul\w*|postpone|prepone)\b/i,
  /\b(?:move|shift)\s+(?:my |the |our )?appointment\b/i,
  /\b(?:move|shift)\s+it\b/i,
  /\bchange\s+(?:my |the |our |an? )?(?:appointment|booking|time|date|slot)\b/i,
  /\bchange\s+it\b/i,
  /\banother\s+(?:time|date|slot|day)\b/i,
  /\bdifferent\s+(?:time|date|slot|day)\b/i,
  /\b(badal\w*|tabdeel\w*|tabdeeli|tabdeel)\b/i,
  /\b(?:doosri|dusri)\s+(?:date|tarikh|appointment|time)\b/i,
  /\b(?:naya|nayi)\s+(?:time|date|waqt|tarikh|appointment)\b/i,
  /تبدیل|تبدیلی|بدل|ملتوی/,
];

const CANCEL_WORD = /\b(cancel\w*|cancell?ation|kansel|mansookh|mansukh)\b|\b(khatam|khatm)\s+kar\w*\b|کینسل|منسوخ|ختم کر/i;

const APPOINTMENT_WORD = /\b(appoint\w*|ap+oint\w*|booking|booked|slot|visit)\b|اپائنٹمنٹ|بکنگ/i;

const BOOK_STRONG_PATTERNS: RegExp[] = [
  /\b(book|booking|reserve)\b/i,
  /\bschedule\s+(?:an?\s+|my\s+|the\s+)?(?:appointment|visit|slot|booking)\b/i,
  /\b(?:want|need|would like|'d like|like|make|take|get|fix|have|arrange|give me)\b[^.?!]{0,30}\b(?:appointment|appointments|booking|slot)\b/i,
  /\bappointment\s+(?:chahiye|chaiye|chahie|chahiya|lena|leni|le|hai|book|karwa|karwana|karana|karwani|karni|karna|mile|milegi|milega|mil|ho|sakti|sakta)\b/i,
  /\b(?:chahiye|chaiye|chahie|lena|leni|karwa\w*|karana|karwani|karni|karna)\s+(?:hai\s+)?(?:ek\s+|koi\s+)?(?:appointment|appoint\w*)\b/i,
  /\b(?:koi\s+)?appointment\s+(?:mil|mile|milegi|milega|mil\s+sak\w*|ho\s+sak\w*|available)\b/i,
  /\b(?:is there|are there|any|koi)\b[^.?!]*\b(?:appointment|appointments|slot|slots|booking)\b/i,
  /\b(?:see|meet|visit|consult|want|need)\s+(?:a\s+|the\s+|to\s+see\s+)?(?:doctor|dentist|physician|daktar|dr\.?)\b/i,
  /\bdoctor\s+(?:ko|se)\s+(?:dikhana|dikhna|milna|baat)\b/i,
  /\b(?:dikhana|dikhna|milna)\s+(?:hai|h|chahta|chahti|chahte)\b/i,
  /\b(?:doctor|dentist|daktar)\s+(?:chahiye|chaiye|chahie|dekhna|milna)\b/i,
  /\b(?:need|want|like|get|have|karwana|karana|karwani|chahiye|chaiye|chahie|book)\b[^.?!]{0,25}\bcheck[\s-]?up\b/i,
  /\bcheck[\s-]?up\s+(?:chahiye|chaiye|chahie|karwana|karana|karwani|hai)\b/i,
  /اپائنٹمنٹ|بکنگ|بک کر|بک کرو|ملنا ہے|ملنا چاہتا|ملنا چاہتی|ملنا چاہتے|دکھانا ہے|دکھانا چاہتا|دکھانا چاہتی|چیک اپ/,
];

function isReschedule(lower: string): boolean {
  return RESCHEDULE_PATTERNS.some((pattern) => pattern.test(lower));
}

function isBookStrong(lower: string, norm: string): boolean {
  if (BOOK_STRONG_PATTERNS.some((pattern) => pattern.test(lower))) return true;
  return /^(?:appointment|appointments|booking|slot)(?: please)?$/.test(norm);
}

function emptyAnalysis(language: Language): AiAnalysis {
  return {
    language,
    intent: 'other',
    name: null,
    service: null,
    reason: null,
    date: null,
    time: null,
    selected_slot: null,
    appointment_choice: null,
    reply: null,
    needs_handover: false,
    handover_reason: null,
    emergency: false,
    faq_topic: null,
  };
}

function mentionsReason(text: string): boolean {
  return serviceWords(text).some((word) => REASON_WORDS.has(word));
}

/** "Book Ali Khan for ..." names the patient; "book an appointment for ..." does not. */
function extractBookedName(text: string): string | null {
  const m = /\bbook\s+(.+?)\s+for\b/i.exec(text);
  return m ? formatStrictName(m[1]) : null;
}

/** Words that tell services apart: "check-up" becomes "checkup", filler is dropped. */
function serviceWords(text: string): string[] {
  const joined = text
    .toLowerCase()
    .replace(/check[\s-]?up/g, 'checkup')
    .replace(/clean up/g, 'cleaning');
  return (joined.match(/[\p{L}\p{M}]+/gu) ?? []).filter((word) => !['and', 'or', 'the', 'a', 'of', 'for'].includes(word));
}

/**
 * Finds the one service the message names. Two of its words are needed ("tooth
 * extraction"), because one alone can be a symptom ("tooth pain"). A single
 * word is enough when the bot has just asked which service. Ties match nothing.
 */
function findService(text: string, clinic: Clinic, justAsked: boolean): string | null {
  const said = new Set(serviceWords(text));
  const scored = clinic.services
    .map(({ name }) => {
      const words = serviceWords(name);
      const hits = words.filter((word) => said.has(word)).length;
      return { name, hits, needed: justAsked ? 1 : Math.min(2, words.length) };
    })
    .filter(({ hits, needed }) => hits >= Math.max(1, needed))
    .sort((a, b) => b.hits - a.hits);
  if (scored.length === 0 || scored[0].hits === scored[1]?.hits) return null;
  return scored[0].name;
}

/** What a flow is waiting for when the caller does not say. */
function inferQuestion(flow: Flow): Question {
  if (flow.step === 'confirm') return 'confirm';
  if (!flow.name) return 'name';
  if (!flow.reason) return 'reason';
  return flow.date ? 'time' : 'date';
}

function yesNoIntent(norm: string, flow: Flow | null, lower: string): AiIntent | null {
  if (detectNegative(norm, flow?.action ?? null, lower)) return 'deny';
  if (detectAffirmative(norm, flow?.action ?? null)) return 'confirm';
  return null;
}

/** "I have an appointment, when is it?" — the bot cannot look up existing bookings. */
const EXISTING_APPOINTMENT_QUESTION =
  /\b(?:when|what\s+time|what\s+date|which\s+date|what\s+day|details|status|confirm)\b[^?.!]*\b(?:my|meri|mera)\s+(?:appointment|booking|slot)\b|\b(?:my|meri|mera)\s+(?:appointment|booking|slot)\b[^?.!]*\b(?:when|what\s+time|what\s+date|which\s+date|details|status)\b|\b(?:have|booked|made)\s+(?:an?\s+)?appointment\b[^?.!]*\b(?:when|what\s+time|what\s+date)\b/i;

export function analyzeLocally(input: AiAnalyzeInput): AiAnalysis {
  const original = normalizeText(input.text).slice(0, 4096);
  const language = detectLanguage(original, input.languageHint);
  const base = emptyAnalysis(language);
  if (!original) return base;

  const lower = original.toLowerCase();
  const norm = normalizeShort(lower);
  const flow = input.flow;

  // Deterministic safety checks. The engine also screens emergencies before
  // calling this function; these cover extra urgent phrasings in auto mode.
  if (LOCAL_EMERGENCY_PATTERNS.some((pattern) => pattern.test(lower))) {
    return { ...base, emergency: true, needs_handover: true, handover_reason: 'emergency' };
  }
  if (HUMAN_PATTERNS.some((pattern) => pattern.test(lower))) {
    return { ...base, intent: 'handover', needs_handover: true, handover_reason: 'human_requested' };
  }
  if (MEDICAL_ADVICE_PATTERNS.some((pattern) => pattern.test(lower))) {
    return { ...base, intent: 'other', needs_handover: true, handover_reason: 'medical_advice' };
  }
  if (OUT_OF_SCOPE_PATTERNS.some((pattern) => pattern.test(lower))) {
    return { ...base, intent: 'other', needs_handover: true, handover_reason: 'out_of_scope' };
  }

  // Dates and times are extracted first, so the words they matched can be
  // blanked out before names/reasons are read from the rest of the message.
  const dateHit = findDate(lower, input.nowMs, input.clinic.timezone);
  let masked = dateHit ? blankRange(lower, dateHit.start, dateHit.end) : lower;
  const timeHit = findTime(masked);
  if (timeHit) masked = blankRange(masked, timeHit.start, timeHit.end);
  let residual = original;
  if (dateHit) residual = blankRange(residual, dateHit.start, dateHit.end);
  if (timeHit) residual = blankRange(residual, timeHit.start, timeHit.end);
  // Drop prepositions left dangling after the date/time words were blanked
  // ("Ali at [tomorrow 10am]" -> "Ali").
  const residualClean = cleanSpaces(residual)
    .replace(/(?:^|\s+)(?:at|on|by|around|about|from|se|ko|this|next)\s*$/i, '')
    .trim();

  const date = dateHit?.date ?? null;
  const time = timeHit?.time ?? null;
  const faqTopic = detectFaqTopic(lower);
  const question = isQuestionLike(lower, norm);
  const asked = flow ? (input.lastQuestion ?? inferQuestion(flow)) : null;

  // Apostrophe-free form so "don't cancel" -> "dont cancel" matches the rules.
  const normApos = normalizeShort(dropApostrophes(lower));
  // Explicit fields are read from the message with date/time words removed, so
  // "my name is Ali, tomorrow 3pm" yields "Ali" rather than failing on digits.
  const explicitName = extractExplicitName(residualClean);
  const explicitReason = extractExplicitReason(residualClean);

  // ---- Confirmation step: clear yes/no is handled before anything else ----
  if (flow && flow.step === 'confirm') {
    const yes = detectAffirmative(normApos, flow.action);
    const no = detectNegative(normApos, flow.action, lower);
    const changedService = flow.action === 'book' ? findService(residualClean, input.clinic, false) : null;
    let intent: AiIntent = 'other';
    if (no) intent = 'deny';
    else if (yes) intent = faqTopic ? 'faq' : 'confirm';
    else if (faqTopic) intent = 'faq';
    else if (date || time) intent = 'provide_info';
    else if (isReschedule(lower)) intent = 'reschedule';
    else if (EXISTING_APPOINTMENT_QUESTION.test(lower)) intent = 'other';
    else if (CANCEL_WORD.test(lower)) intent = 'cancel';
    else if (isBookStrong(lower, norm)) intent = 'book';
    else if (isGreetingOnly(norm)) intent = 'greeting';
    else if (question) intent = 'faq';
    else if (explicitName || explicitReason || changedService) intent = 'provide_info';

    if (intent === 'faq') {
      return { ...base, intent, faq_topic: faqTopic ?? 'other' };
    }
    return {
      ...base,
      intent,
      service: changedService,
      name: flow.action === 'book' ? explicitName : null,
      reason: flow.action === 'book' ? explicitReason : null,
      date,
      time,
    };
  }

  // ---- New request or collection step: classify intent ----
  const hasAppointmentWord = APPOINTMENT_WORD.test(lower);
  const cancelWord = CANCEL_WORD.test(lower);
  const strongBook =
    isBookStrong(lower, norm) ||
    (!flow && hasAppointmentWord && Boolean(date || time) && !cancelWord && !isReschedule(lower));
  const existingQuestion =
    question &&
    EXISTING_APPOINTMENT_QUESTION.test(lower) &&
    !cancelWord &&
    !isReschedule(lower) &&
    !date &&
    !time;
  const cancelNegated = CANCEL_NEGATED.test(lower) || CANCEL_NEGATED.test(normApos);
  const bookNegated = BOOK_NEGATED.test(lower) || BOOK_NEGATED.test(normApos);

  let intent: AiIntent = 'other';
  if (existingQuestion) {
    intent = 'other';
  } else if (isReschedule(lower)) {
    intent = 'reschedule';
  } else if (cancelNegated || bookNegated) {
    intent = 'deny';
  } else if (cancelWord && (hasAppointmentWord || !flow || flow.action === 'cancel')) {
    intent = 'cancel';
  } else if (cancelWord && flow) {
    // Bare "cancel" while in the middle of another flow aborts that flow.
    intent = 'deny';
  } else if (strongBook) {
    intent = 'book';
  } else if (faqTopic && !(asked === 'reason' && !question && faqTopic === 'doctors')) {
    // "doctor visit for fever" answers "what is the reason?"; it is not a question.
    intent = 'faq';
  } else if (isGreetingOnly(norm)) {
    intent = 'greeting';
  } else if (yesNoIntent(normApos, flow, lower)) {
    intent = yesNoIntent(normApos, flow, lower)!;
  } else if (flow) {
    intent = 'provide_info';
  } else if (question) {
    intent = 'faq';
  } else if (
    findService(residualClean, input.clinic, false) ||
    /\b(check[\s-]?up|consultation|dressing)\b/i.test(lower)
  ) {
    intent = 'book';
  }

  // FAQ questions are answered from clinic facts only, never as booking fields.
  // "other" tells the engine this is a question the clinic facts do not cover.
  if (existingQuestion) return { ...base, intent: 'faq', faq_topic: 'other' };
  if (intent === 'faq') return { ...base, intent, faq_topic: faqTopic ?? 'other' };

  // ---- Booking fields (name, short reason) ----
  const isBookFlow = flow?.action === 'book';
  const bookContext = !flow ? intent === 'book' : isBookFlow;
  let name: string | null = null;
  let reason: string | null = null;
  let service: string | null = null;
  const givesDetails = intent !== 'greeting' && intent !== 'deny' && intent !== 'confirm';

  if (bookContext) {
    if (givesDetails) service = findService(residualClean, input.clinic, asked === 'service');
    if (!flow) {
      // New "book ..." request: pull the patient name from "my name is X",
      // "book X for", "for X" or "for my son X". A "for ..." clause or the rest
      // of the sentence is the reason only when it holds a symptom or treatment.
      let skipImplicitReason = false;
      const forClause = extractForClause(residualClean);
      name = explicitName ?? extractBookedName(residualClean);
      if (name) {
        if (forClause && !question && mentionsReason(forClause)) reason = implicitReason(forClause);
      } else {
        if (forClause && RELATION_ONLY.test(forClause)) {
          // "book for my wife" — relation only, still need the patient's name.
          skipImplicitReason = true;
        } else if (forClause) {
          const clauseForName = stripRelationPrefix(forClause);
          const candidate = formatName(clauseForName);
          if (candidate) {
            name = candidate;
            // "book for Ali for dental check-up" — the second "for" is the reason.
            const tail = /\bfor\s+(.+)$/i.exec(clauseForName);
            if (tail && !question) reason = implicitReason(tail[1]);
          } else if (!question && mentionsReason(forClause)) {
            reason = implicitReason(forClause);
          }
        }
      }
      reason = explicitReason ?? reason;
      if (!name && !reason && !question && !skipImplicitReason && mentionsReason(residualClean)) {
        reason = implicitReason(residualClean);
      }
    } else if (asked === 'reason') {
      // Awaiting the visit reason: explicit "reason is ..." wins, an explicit
      // name is treated as a name correction, otherwise the rest is the reason.
      if (explicitReason) reason = explicitReason;
      else if (explicitName) name = explicitName;
      else if (!question) reason = implicitReason(residualClean);
    } else if (asked === 'name') {
      // Awaiting the patient name. Only a whole-message name counts, so
      // sentences like "I need an appointment" or "fever" are never names.
      if (explicitName) {
        name = explicitName;
      } else if (!question && givesDetails) {
        const forClause = extractForClause(residualClean);
        if (forClause) {
          if (!RELATION_ONLY.test(forClause)) name = formatName(stripRelationPrefix(forClause));
        } else {
          // The whole message, or one comma-separated part of it, must be a name.
          const parts = residualClean.split(/[,،\n]/).map(cleanSpaces).filter(Boolean);
          name = formatStrictName(residualClean);
          const namePart = name ? -1 : parts.findIndex((part) => formatStrictName(part) !== null);
          if (namePart >= 0) {
            name = formatStrictName(parts[namePart]);
            const rest = parts.filter((_, index) => index !== namePart).join(', ');
            if (!flow.reason && mentionsReason(rest)) reason = implicitReason(rest);
          }
        }
        if (!name && !flow.reason && !explicitReason && intent === 'provide_info' && mentionsReason(residualClean)) {
          reason = implicitReason(residualClean);
        }
      }
      if (explicitReason) reason = explicitReason;
    } else {
      // Asked for something else: take a reason only when it is clearly one.
      const reasonText = asked === 'service' ? residualClean : extractForClause(residualClean);
      if (!flow.reason && !service && !question && givesDetails && reasonText && mentionsReason(reasonText)) {
        reason = implicitReason(reasonText);
      }
      // Name and reason already collected: accept explicit corrections only.
      if (explicitName && explicitName !== flow?.name) name = explicitName;
      if (explicitReason && explicitReason !== flow?.reason) reason = explicitReason;
    }
  }

  // ---- Numbered choice from an offered slot/appointment list ----
  let selectedSlot: number | null = null;
  let appointmentChoice: number | null = null;
  if (!date && !time && givesDetails) {
    const choice = parseChoice(norm);
    if (choice !== null && asked === 'service') {
      service = input.clinic.services[choice - 1]?.name ?? service;
    } else if (choice !== null) {
      const appointments = input.offeredAppointments;
      const slots = input.offeredSlots;
      const choosingAppointment = appointments.length > 0 && !(flow && flow.targetAppointmentId);
      if (choosingAppointment) {
        if (choice <= appointments.length) appointmentChoice = choice;
      } else if (slots.length > 0 && choice <= slots.length) {
        selectedSlot = choice;
      }
    }
  }

  // A question in the middle of a flow that is not about clinic facts and
  // does not supply any booking detail is one the rules cannot answer. Say so
  // instead of storing it as a name/reason or guessing.
  if (
    flow &&
    question &&
    !date &&
    !time &&
    !name &&
    !service &&
    !reason &&
    selectedSlot === null &&
    appointmentChoice === null
  ) {
    return { ...base, intent: 'faq', faq_topic: 'other' };
  }

  return {
    ...base,
    intent,
    name,
    service,
    reason,
    date,
    time,
    selected_slot: selectedSlot,
    appointment_choice: appointmentChoice,
    faq_topic: faqTopic,
  };
}

