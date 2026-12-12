'use strict';
const { fail } = require('./safety');
const DAY = 86400000, HOUR = 3600000;
const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const formatters = new Map();
function formatter(timezone) {
  let result = formatters.get(timezone);
  if (!result) {
    try {
      result = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    } catch { fail('Enter an IANA timezone such as America/Los_Angeles or UTC.'); }
    if (formatters.size >= 32) formatters.delete(formatters.keys().next().value);
    formatters.set(timezone, result);
  }
  return result;
}
function weekdays(value) {
  if (value == null || value === '') return [1, 2, 3, 4, 5, 6, 7];
  if (typeof value !== 'string' || value.length > 40) fail('Use comma-separated weekday names: mon,tue,wed,thu,fri,sat,sun.');
  const result = value.toLowerCase().split(',').map(day => days.indexOf(day.trim()) + 1);
  if (!result.length || result.length > 7 || result.some(day => day < 1)) fail('Use comma-separated weekday names: mon,tue,wed,thu,fri,sat,sun.');
  return [...new Set(result)].sort((a, b) => a - b);
}
function normalize(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['time', 'timezone', 'weekdays'].includes(key))) fail('Invalid calendar schedule.');
  if (typeof value.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)) fail('Use 24-hour HH:MM for `time`, such as `09:00` or `17:30`.');
  if (typeof value.timezone !== 'string' || !value.timezone || value.timezone.length > 100 || /^[+-]/.test(value.timezone)) fail('Enter an IANA timezone such as America/Los_Angeles or UTC.');
  const timezone = formatter(value.timezone).resolvedOptions().timeZone;
  const selected = value.weekdays ?? [1, 2, 3, 4, 5, 6, 7];
  if (!Array.isArray(selected) || !selected.length || selected.length > 7 || selected.some(day => !Number.isInteger(day) || day < 1 || day > 7)) fail('Choose at least one weekday, numbered Monday=1 through Sunday=7.');
  return { time: value.time, timezone, weekdays: [...new Set(selected)].sort((a, b) => a - b) };
}
function parts(format, instant) {
  const result = {};
  for (const part of format.formatToParts(instant)) if (['year', 'month', 'day', 'hour', 'minute', 'second'].includes(part.type)) result[part.type] = Number(part.value);
  return result;
}
function wall(value) { return Date.UTC(value.year, value.month - 1, value.day, value.hour ?? 0, value.minute ?? 0, value.second ?? 0); }
function firstOccurrence(format, target) {
  const wanted = wall(target), offsets = new Set();
  // Sample on both sides of a possible transition. This includes half-hour and date-line shifts.
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = wanted + hours * HOUR;
    offsets.add(wall(parts(format, sample)) - sample);
  }
  const candidates = [];
  for (const offset of offsets) {
    const instant = wanted - offset, local = parts(format, instant);
    if (['year', 'month', 'day', 'hour', 'minute', 'second'].every(key => local[key] === target[key])) candidates.push(instant);
  }
  // No match means a DST gap. A fold has two matches; only its first occurrence is eligible.
  return candidates.length ? Math.min(...candidates) : null;
}
function next(value, after) {
  const schedule = normalize(value);
  if (!Number.isFinite(after) || after < 0 || after > 253402128000000) fail('The schedule timestamp is outside the supported range.');
  const format = formatter(schedule.timezone), current = parts(format, after);
  const midnight = wall({ year: current.year, month: current.month, day: current.day });
  const [hour, minute] = schedule.time.split(':').map(Number);
  // A weekly selection plus one skipped local day fits in this bounded fortnight search.
  for (let offset = 0; offset <= 14; offset++) {
    const date = new Date(midnight + offset * DAY), weekday = date.getUTCDay() || 7;
    if (!schedule.weekdays.includes(weekday)) continue;
    const instant = firstOccurrence(format, { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1,
      day: date.getUTCDate(), hour, minute, second: 0 });
    if (instant !== null && instant > after) return instant;
  }
  fail('No calendar occurrence was found within the next two weeks.');
}
function label(value) {
  const schedule = normalize(value);
  return `${schedule.time} ${schedule.timezone} · ${schedule.weekdays.length === 7 ? 'daily' : schedule.weekdays.map(day => days[day - 1]).join(',')}`;
}
module.exports = { normalize, weekdays, next, label };
