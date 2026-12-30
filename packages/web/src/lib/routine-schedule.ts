import type { RoutineSchedule } from '@starbayhq/pilot-core/contracts';

export const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const week = [1, 2, 3, 4, 5, 6, 0];
// The local digits of a one-off, formatted as if they were UTC.
const wallTime = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' });
export const timeOptions = { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' } as const;
const formats = new Map<string, Intl.DateTimeFormat | undefined>();
export type Frequency = 'once' | 'daily' | 'weekdays' | 'weekly' | 'cron';

function formatIn(timeZone: string, weekday?: 'short') {
  const key = timeZone + ' ' + weekday;
  if (!formats.has(key)) {
    let format: Intl.DateTimeFormat | undefined;
    // The host can know a timezone that this browser doesn't.
    try { format = new Intl.DateTimeFormat(undefined, { ...timeOptions, weekday, timeZone }); } catch {}
    formats.set(key, format);
  }
  return formats.get(key);
}
// The device can use another name for the same timezone, such as Cuba for America/Havana.
export function isDeviceZone(timezone: string, local: Intl.DateTimeFormat) {
  try {
    const here = local.resolvedOptions().timeZone;
    return !!here && (here === timezone || here === formatIn(timezone, 'short')?.resolvedOptions().timeZone);
  } catch { return false; }
}
/**
 * An instant in the routine's timezone, which can differ from the browser's, so the zone is named.
 * The host runs the schedule, so its UTC offset in minutes wins over the browser's timezone data.
 */
export function formatRoutineTime(at: number, timezone: string, offset?: number, weekday?: 'short') {
  const format = formatIn(timezone, weekday), utc = formatIn('UTC', weekday)!;
  if (offset === undefined) return (format ?? utc).format(at);
  const size = Math.abs(offset), minutes = size % 60;
  const zone = 'GMT' + (offset ? (offset < 0 ? '-' : '+') + Math.floor(size / 60) : '') + (minutes ? ':' + String(minutes).padStart(2, '0') : '');
  const local = (format: Intl.DateTimeFormat, at: number) =>
    format.formatToParts(at).map(part => part.type === 'timeZoneName' ? zone : part.value).join('');
  const host = local(utc, at + offset * 60_000);
  return format && local(format, at) === host ? format.format(at) : host;
}
export function frequencyOf(schedule?: RoutineSchedule): { frequency: Frequency; time: string; day: string } {
  const defaults = { time: '09:00', day: '1' };
  if (!schedule) return { frequency: 'weekdays', ...defaults };
  if (schedule.kind === 'once') return { frequency: 'once', ...defaults };
  const match = /^(\d{1,2}) +(\d{1,2}) +\* +\* +(\*|1-5|[0-7](?:,[0-7])*)$/.exec(schedule.expression);
  if (!match || Number(match[1]) > 59 || Number(match[2]) > 23) return { frequency: 'cron', ...defaults };
  const [, minute, hour, field] = match;
  // Cron accepts both 0 and 7 for Sunday, but rejects duplicate days.
  const values = field.replaceAll('7', '0').split(',');
  if (new Set(values).size !== values.length) return { frequency: 'cron', ...defaults };
  const day = values.sort().join(',');
  return { frequency: day === '*' ? 'daily' : day === '1-5' ? 'weekdays' : 'weekly',
    time: hour.padStart(2, '0') + ':' + minute.padStart(2, '0'), day };
}
export function describeSchedule(schedule: RoutineSchedule) {
  if (schedule.kind === 'once') {
    const local = new Date(schedule.localTime + 'Z');
    return 'Once · ' + (Number.isNaN(local.getTime()) ? schedule.localTime : wallTime.format(local)) + ' · ' + schedule.timezone;
  }
  const { frequency, time, day } = frequencyOf(schedule);
  const label = frequency === 'daily' ? 'Daily' : frequency === 'weekdays' ? 'Weekdays'
    : day.includes(',') ? week.filter(i => day.includes(String(i))).map(i => days[i].slice(0, 3)).join(', ') : days[Number(day)];
  return (frequency === 'cron' ? schedule.expression : label + ' at ' + time) + ' · ' + schedule.timezone;
}
