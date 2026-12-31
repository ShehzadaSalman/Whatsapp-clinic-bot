import { DateTime } from 'luxon';
import type { Clinic } from './types';

export const WINDOW_MS = 24 * 60 * 60 * 1000;

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export function clinicNow(nowMs: number, timezone: string): DateTime {
  return DateTime.fromMillis(nowMs, { zone: timezone });
}

export function clinicToday(nowMs: number, timezone: string): string {
  return clinicNow(nowMs, timezone).toISODate()!;
}

export function addDays(date: string, days: number, timezone: string): string {
  return DateTime.fromISO(date, { zone: timezone }).plus({ days }).toISODate()!;
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const dt = DateTime.fromISO(value, { zone: 'utc' });
  return dt.isValid && dt.toISODate() === value;
}

export function isHhMm(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function minutesFromHhMm(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

function hhMmFromMinutes(total: number): string {
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Converts a clinic-local wall-clock date and time into a UTC epoch value.
 * Returns null when the combination is not a real local date/time.
 */
export function localToUtcMs(date: string, time: string, timezone: string): number | null {
  if (!isIsoDate(date) || !isHhMm(time)) return null;
  const dt = DateTime.fromISO(`${date}T${time}:00`, { zone: timezone });
  if (!dt.isValid) return null;
  if (dt.toISODate() !== date || dt.toFormat('HH:mm') !== time) return null;
  return dt.toMillis();
}

export function localParts(ms: number, timezone: string): { date: string; time: string } {
  const dt = DateTime.fromMillis(ms, { zone: timezone });
  return { date: dt.toISODate()!, time: dt.toFormat('HH:mm') };
}

function scheduleForDate(date: string, clinic: Clinic): { open: number; close: number } | null {
  const dt = DateTime.fromISO(date, { zone: 'utc' });
  if (!dt.isValid) return null;
  const weekday = WEEKDAY_KEYS[dt.weekday - 1];
  const block = clinic.hours.schedule.find((entry) => entry.days.includes(weekday));
  if (!block) return null;
  return { open: minutesFromHhMm(block.open), close: minutesFromHhMm(block.close) };
}

/**
 * Every slot the clinic's schedule allows on a date, ignoring bookings and the
 * current time. Slots are aligned to opening time and are 30 minutes apart by
 * default (clinic.appointmentMinutes).
 */
export function theoreticalSlotsForDate(date: string, clinic: Clinic): number[] {
  const schedule = scheduleForDate(date, clinic);
  if (!schedule) return [];
  const duration = clinic.appointmentMinutes;
  const slots: number[] = [];
  for (let start = schedule.open; start + duration <= schedule.close; start += duration) {
    const ms = localToUtcMs(date, hhMmFromMinutes(start), clinic.timezone);
    if (ms !== null) slots.push(ms);
  }
  return slots;
}

/** True only when the instant is a real, schedule-aligned clinic slot. */
export function isValidSlotInstant(ms: number, clinic: Clinic): boolean {
  const { date } = localParts(ms, clinic.timezone);
  return theoreticalSlotsForDate(date, clinic).includes(ms);
}

export function formatSlot(ms: number, timezone: string): string {
  return DateTime.fromMillis(ms, { zone: timezone }).setLocale('en-GB').toFormat('ccc d LLL, h:mm a');
}

export function formatDateLabel(date: string, timezone: string): string {
  return DateTime.fromISO(date, { zone: timezone }).setLocale('en-GB').toFormat('ccc d LLL yyyy');
}

export function formatDateTime(ms: number, timezone: string): string {
  return DateTime.fromMillis(ms, { zone: timezone }).setLocale('en-GB').toFormat('ccc d LLL yyyy, h:mm a');
}

/** True while a free-form (non-template) message is allowed. */
export function isWithinCustomerWindow(lastInboundAt: number | null, nowMs: number): boolean {
  if (lastInboundAt === null) return false;
  return nowMs - lastInboundAt < WINDOW_MS;
}

/**
 * Local hour/minutes in both 24-hour and 12-hour form. Used to build the
 * numeric allow-list for the AI reply grounding check.
 */
export function hourMinuteVariants(hhmm: string): string[] {
  const [hour, minute] = hhmm.split(':').map(Number);
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return [
    String(hour),
    String(hour).padStart(2, '0'),
    String(twelve),
    String(twelve).padStart(2, '0'),
    String(minute),
    String(minute).padStart(2, '0'),
  ];
}
