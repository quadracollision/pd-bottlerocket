const datePattern = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?([Zz]|[+-]\d{2}:\d{2}))?$/;
const units = new Map([
  ['second', 1000],
  ['minute', 60000],
  ['hour', 3600000],
  ['day', 86400000],
]);
const maxTimestamp = 8640000000000000;
const durations = new Map([['millisecond', 1], ...units, ['week', 7 * units.get('day')]]);
const localDates = new Map();

function daysInMonth(year, month) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function timestamp(value) {
  if (!Number.isSafeInteger(value) || Math.abs(value) > maxTimestamp) {
    throw new Error('Expected an in-range Unix timestamp in whole milliseconds.');
  }
  return value;
}

export function parseTime(value) {
  const match = typeof value === 'string' && datePattern.exec(value);
  if (!match || match[0] !== value || match[1] === '-000000') {
    throw new Error('Expected an ISO date or a timestamp with an explicit UTC offset.');
  }
  const [, year, month, day, hour = '00', minute = '00', seconds = '00', fraction = '', zone = 'Z'] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const lastDay = daysInMonth(y, m);
  if (!(d >= 1 && d <= lastDay) || Number(hour) > 23 || Number(minute) > 59 || Number(seconds) > 59) {
    throw new Error('Invalid calendar date or clock time.');
  }
  let offset = 0;
  if (zone.length > 1) {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(4));
    if (hours > 23 || minutes > 59) throw new Error('Invalid UTC offset.');
    offset = (hours * 60 + minutes) * (zone[0] === '-' ? -1 : 1);
  }
  const time = Number(hour) * units.get('hour') + (Number(minute) - offset) * units.get('minute') +
    Number(seconds) * units.get('second') + Number(fraction.padEnd(3, '0'));
  const daySize = units.get('day');
  const dayOffset = Math.floor(time / daySize);
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d + dayOffset);
  return timestamp(date.getTime() + time - dayOffset * daySize);
}

export function formatTime(value) {
  return new Date(timestamp(value)).toISOString();
}

export function dateInZone(value, timeZone = 'UTC') {
  const ms = timestamp(value);
  if (typeof timeZone !== 'string' || !timeZone || /^[+-]/.test(timeZone)) {
    throw new Error('Expected a named time zone such as America/New_York.');
  }
  let format = localDates.get(timeZone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        calendar: 'gregory', numberingSystem: 'latn', timeZone,
        era: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new Error(`Unknown time zone: ${timeZone}.`, { cause: error });
    }
    if (localDates.size === 16) localDates.delete(localDates.keys().next().value);
    localDates.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, value]));
  const year = parts.era === 'BC' ? 1 - Number(parts.year) : Number(parts.year);
  const isoYear = year >= 0 && year <= 9999 ? String(year).padStart(4, '0') :
    (year < 0 ? '-' : '+') + String(Math.abs(year)).padStart(6, '0');
  return `${isoYear}-${parts.month}-${parts.day}`;
}

export function floorTime(value, unit) {
  const ms = timestamp(value);
  const size = units.get(unit);
  if (size) return timestamp(Math.floor(ms / size) * size);
  const date = new Date(ms);
  date.setUTCHours(0, 0, 0, 0);
  switch (unit) {
    case 'week': date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7); break;
    case 'month': date.setUTCDate(1); break;
    case 'year': date.setUTCMonth(0, 1); break;
    default: throw new Error(`Unknown time bucket: ${String(unit)}.`);
  }
  return timestamp(date.getTime());
}

export function addTime(value, amount, unit) {
  const ms = timestamp(value);
  if (!Number.isSafeInteger(amount)) throw new Error('Time offsets must be whole numbers.');
  const size = durations.get(unit);
  if (size !== undefined) return timestamp(Number(BigInt(ms) + BigInt(amount) * BigInt(size)));
  if (unit !== 'month' && unit !== 'year') throw new Error(`Unknown time unit: ${String(unit)}.`);

  const date = new Date(ms);
  const totalMonths = date.getUTCFullYear() * 12 + date.getUTCMonth() + amount * (unit === 'year' ? 12 : 1);
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths - year * 12;
  date.setUTCFullYear(year, month, Math.min(date.getUTCDate(), daysInMonth(year, month + 1)));
  return timestamp(date.getTime());
}

export function diffTime(end, start, unit) {
  const size = durations.get(unit);
  if (size === undefined) throw new Error(`Expected a fixed duration unit, received ${String(unit)}.`);
  const elapsed = BigInt(timestamp(end)) - BigInt(timestamp(start));
  const quotient = Number(elapsed / BigInt(size));
  if (!Number.isSafeInteger(quotient)) throw new Error('Elapsed time exceeds the safe integer range for this unit.');
  return quotient + Number(elapsed % BigInt(size)) / size;
}
