import { RateCardError } from './errors.js';

/**
 * An instant on either clock, as whole epoch milliseconds.
 *
 * Both axes of this library are instants, not dates. A calendar date is not
 * a point in time until somebody says which offset it is a date in, and a
 * billing period boundary that means one thing in New York and another in
 * Berlin will move usage between invoices depending on where the server
 * that ran the job happened to be.
 */
export type Instant = number;

export type InstantInput = Date | number | string;

/**
 * Numbers below this are refused as instants.
 *
 * 1e11 milliseconds is 1973, and 1e11 seconds is the year 5138, so any
 * plausible epoch-seconds value from this century lands under the bar while
 * every plausible epoch-milliseconds value clears it. The failure this
 * catches is quiet and expensive: seconds passed where milliseconds are
 * expected put every rate row in January 1970, at which point every row
 * covers every usage instant and the resolver silently returns whichever
 * one happens to sort last.
 */
const MIN_PLAUSIBLE_MS = 100_000_000_000;

/** ISO 8601 date with no time part. Defined as UTC midnight by the spec. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** ISO 8601 date and time that carries an explicit offset or Z. */
const DATE_TIME_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Normalises a caller-supplied timestamp, refusing the forms that are
 * ambiguous rather than picking an interpretation.
 *
 * The refusal that matters most is the zoneless date-time. `Date.parse`
 * reads "2026-03-01T00:00:00" in the local zone of whatever machine is
 * running and "2026-03-01" as UTC, so the same period boundary shifts by
 * hours depending on which of the two forms a caller happened to write and
 * where the process is deployed. Usage recorded near midnight then lands in
 * a different billing period on a developer laptop than in production.
 */
export function toInstant(value: InstantInput, label: string): Instant {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isNaN(ms)) {
      throw new RateCardError(
        `${label} was an Invalid Date. A Date built from an unparseable string carries NaN, and NaN compares false against every boundary, so the row would sort into no interval at all and the resolver would report that no rate covers the usage. Build the Date from an ISO 8601 string with an explicit offset, or pass that string directly.`,
        'badInput',
        { label },
      );
    }
    return ms;
  }

  if (typeof value === 'string') {
    if (!DATE_ONLY.test(value) && !DATE_TIME_ZONED.test(value)) {
      throw new RateCardError(
        `${label} was the string ${JSON.stringify(value)}, which is not an ISO 8601 timestamp this library will accept. A date-time without an offset ("2026-03-01T00:00:00") is parsed in the local zone of whichever machine runs the code, while a bare date ("2026-03-01") is parsed as UTC, so the two forms disagree by up to a day and usage recorded near a period boundary lands on a different invoice in production than in a test. Pass "2026-03-01", or "2026-03-01T00:00:00Z", or "2026-03-01T00:00:00-05:00".`,
        'badInput',
        { label, value },
      );
    }
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) {
      throw new RateCardError(
        `${label} was the string ${JSON.stringify(value)}, which has the shape of an ISO 8601 timestamp but does not name a real instant (month 13 and day 32 both fail here). Correct the value at the source; this library will not round it to the nearest valid date.`,
        'badInput',
        { label, value },
      );
    }
    return ms;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RateCardError(
        `${label} was ${String(value)}, which is not a finite number. Infinity and NaN both survive arithmetic silently and then compare false against every interval boundary, so a row carrying one is invisible to the resolver rather than loudly wrong.`,
        'badInput',
        { label, value },
      );
    }
    if (!Number.isInteger(value)) {
      throw new RateCardError(
        `${label} was ${value}, which is not a whole number of milliseconds. Fractional milliseconds cannot survive a round trip through Date or through most databases, so two timestamps that compare unequal here would compare equal after storage and a half-open interval would stop being half-open. Round to a whole millisecond before calling.`,
        'badInput',
        { label, value },
      );
    }
    if (Math.abs(value) < MIN_PLAUSIBLE_MS) {
      throw new RateCardError(
        `${label} was ${value}, which is too small to be epoch milliseconds and looks like epoch seconds. Read as milliseconds it lands in ${new Date(value).toISOString()}, which is before any rate card exists, and a rate row dated there covers every usage instant forever. Multiply by 1000, or pass a Date or an ISO 8601 string so the unit is not in question.`,
        'badInput',
        { label, value },
      );
    }
    return value;
  }

  throw new RateCardError(
    `${label} was ${value === null ? 'null' : typeof value}, but a timestamp must be a Date, whole epoch milliseconds, or an ISO 8601 string with an explicit offset. Nothing else has a single unambiguous reading.`,
    'badInput',
    { label },
  );
}

/** Renders an instant the way every error message in this library does. */
export function formatInstant(instant: Instant): string {
  return new Date(instant).toISOString();
}
