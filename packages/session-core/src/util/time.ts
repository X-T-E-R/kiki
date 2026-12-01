/** Relative/duration time formatting for the UI, localized via the i18n layer. */

import { translate, type Locale } from '../i18n/locale';

const SHORT_DATE_FORMATTERS = new Map<Locale, Intl.DateTimeFormat>();

function shortDateFormatter(locale: Locale): Intl.DateTimeFormat {
  let formatter = SHORT_DATE_FORMATTERS.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
    });
    SHORT_DATE_FORMATTERS.set(locale, formatter);
  }
  return formatter;
}

export function relativeTime(iso: string, locale: Locale = 'en'): string {
  return formatRelativeTime(iso, locale, false);
}

export function relativeTimeCompact(iso: string, locale: Locale = 'en'): string {
  return formatRelativeTime(iso, locale, true);
}

function formatRelativeTime(iso: string, locale: Locale, compact: boolean): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (compact && seconds < 60) return translate(locale, 'time.compactNow');
  if (seconds < 10) return translate(locale, 'time.justNow');
  if (seconds < 60) return translate(locale, 'time.secondsAgo', { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return translate(locale, compact ? 'time.compactMinutes' : 'time.minutesAgo', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return translate(locale, compact ? 'time.compactHours' : 'time.hoursAgo', { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return translate(locale, compact ? 'time.compactDays' : 'time.daysAgo', { n: days });
  return shortDateFormatter(locale).format(then);
}

export function formatDuration(ms: number, locale: Locale = 'en'): string {
  if (ms < 1000) return translate(locale, 'time.durationMs', { n: Math.round(ms) });
  const seconds = ms / 1000;
  if (seconds < 60) return translate(locale, 'time.durationSeconds', { n: seconds.toFixed(1) });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return translate(locale, 'time.durationMinutes', { m: minutes, s: Math.round(seconds % 60) });
  // Past an hour the seconds are noise; past a day, so are the minutes.
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return translate(locale, 'time.durationHours', { h: hours, m: minutes % 60 });
  return translate(locale, 'time.durationDays', { d: Math.floor(hours / 24), h: hours % 24 });
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(2)}M`;
}

/** "in 5m" style for future instants; 'expired' once past. */
export function timeUntil(iso: string, locale: Locale = 'en'): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.floor((then - Date.now()) / 1000);
  if (seconds <= 0) return translate(locale, 'time.expired');
  if (seconds < 60) return translate(locale, 'time.secondsLeft', { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return translate(locale, 'time.minutesLeft', { n: minutes });
  const hours = Math.floor(minutes / 60);
  return translate(locale, 'time.hoursLeft', { n: hours });
}

/**
 * How long until an instant, as a bare duration ("7h", "42m").
 *
 * `timeUntil` already carries its own "left" wording for a countdown that is
 * the whole sentence. This is for when the duration is one part of a longer
 * line — "closes in 7h" — where repeating it reads as a stutter.
 */
export function durationUntil(iso: string, locale: Locale = 'en'): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const ms = then - Date.now();
  if (ms <= 0) return translate(locale, 'time.expired');
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return translate(locale, 'st.web.minutes', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return translate(locale, 'st.web.hours', { n: hours });
  return translate(locale, 'st.web.days', { n: Math.floor(hours / 24) });
}
