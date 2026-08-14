import { RateCardError } from './errors.js';

/**
 * A price, held exactly, as `digits / 10 ** scale`.
 *
 * Prices arrive as strings and stay integral all the way through. The
 * alternative is a JavaScript number, and 15.005 is not representable in
 * binary floating point: it is stored as 15.004999999999999449329379785,
 * so the usual "round to cents" step rounds it down and the invoice is a
 * cent light on every single line. At 1.2 billion units per line that is
 * not a rounding curiosity, it is a real number of dollars.
 */
export interface Decimal {
  readonly digits: bigint;
  readonly scale: number;
}

/**
 * An amount of money as a whole number of minor units, with the exponent
 * that says how many of those make one major unit (2 for USD, 0 for JPY).
 */
export interface Money {
  readonly currency: string;
  readonly exponent: number;
  readonly minorUnits: bigint;
}

/**
 * `half-even` is the default because it is the only one of the three that
 * does not drift. Rounding halves up biases every tie in the same
 * direction, and a card with many small lines accumulates that bias into a
 * number a customer can notice. `down` truncates toward zero.
 */
export type RoundingMode = 'half-even' | 'half-up' | 'down';

const DECIMAL_TEXT = /^-?\d{1,20}(\.\d{1,12})?$/;

const MAX_FRACTION_DIGITS = 12;

export function parseDecimal(text: unknown, label: string): Decimal {
  if (typeof text !== 'string') {
    throw new RateCardError(
      `${label} was ${typeof text === 'number' ? `the number ${String(text)}` : typeof text}, but prices must be given as strings. Binary floating point cannot represent most decimal prices exactly: 0.07 is really 0.070000000000000006661338147751, and a price that is wrong in the seventeenth digit becomes a bill that is wrong in the first once it is multiplied by a billion units. Pass ${typeof text === 'number' ? JSON.stringify(String(text)) : '"15.00"'} instead.`,
      'badInput',
      { label },
    );
  }
  if (!DECIMAL_TEXT.test(text)) {
    throw new RateCardError(
      `${label} was ${JSON.stringify(text)}, which is not a plain decimal number. Exponent notation ("1.5e-3"), thousands separators, currency symbols, and trailing dots are all refused rather than guessed at, because each one has more than one plausible reading and a misread price is invisible until an invoice goes out. Write the digits, optionally a single dot, and up to ${MAX_FRACTION_DIGITS} more digits.`,
      'badInput',
      { label, value: text },
    );
  }

  const negative = text.startsWith('-');
  const body = negative ? text.slice(1) : text;
  const dot = body.indexOf('.');
  const whole = dot === -1 ? body : body.slice(0, dot);
  const fraction = dot === -1 ? '' : body.slice(dot + 1);
  const digits = BigInt(whole + fraction) * (negative ? -1n : 1n);
  return { digits, scale: fraction.length };
}

const POW10: bigint[] = [];
export function pow10(exponent: number): bigint {
  if (exponent < 0 || !Number.isInteger(exponent)) {
    throw new RateCardError(
      `pow10 was called with ${exponent}, which is not a non-negative integer. This is an internal invariant of the money arithmetic and reaching it means a scale or currency exponent escaped validation.`,
      'invariant',
      { exponent },
    );
  }
  for (let i = POW10.length; i <= exponent; i += 1) {
    POW10[i] = i === 0 ? 1n : POW10[i - 1]! * 10n;
  }
  return POW10[exponent]!;
}

/**
 * Exact integer division with an explicit rounding mode.
 *
 * Written over bigint rather than over Number so that the intermediate
 * product of a large quantity and a high-precision price never loses a
 * digit. 1.2e9 units times a price scaled by 1e12 is 1.2e21, which is well
 * past the 9.007e15 where Number stops being able to count by one.
 */
export function divideRounded(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) {
    throw new RateCardError(
      'A price was divided by zero while costing a line. A rate whose `per` is zero would mean the price covers no units at all, and that is refused when the rate is recorded, so reaching this point means the assertion store was modified outside this library.',
      'invariant',
      {},
    );
  }
  let num = numerator;
  let den = denominator;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const negative = num < 0n;
  const magnitude = negative ? -num : num;
  const quotient = magnitude / den;
  const remainder = magnitude % den;
  let rounded = quotient;
  if (remainder !== 0n && mode !== 'down') {
    const twice = remainder * 2n;
    if (twice > den) {
      rounded = quotient + 1n;
    } else if (twice === den) {
      // Exactly half. `half-up` always steps away from zero; `half-even`
      // only steps when it would otherwise land on an odd unit, which is
      // what keeps a long run of ties from drifting in one direction.
      if (mode === 'half-up' || quotient % 2n === 1n) rounded = quotient + 1n;
    }
  }
  return negative ? -rounded : rounded;
}

/**
 * The cost of `quantity` units at `price` per `per` units, rounded once,
 * at the end, from the exact rational value.
 *
 * Rounding the price down to cents first and multiplying afterwards is the
 * common shortcut and it is wrong by construction: a rate of 15.00 per
 * 1,000,000 units is 0.000015 per unit, which is zero cents, so every line
 * on the invoice costs nothing.
 */
export function costOf(
  quantity: bigint,
  price: Decimal,
  per: bigint,
  currency: string,
  exponent: number,
  mode: RoundingMode,
): Money {
  const numerator = quantity * price.digits * pow10(exponent);
  const denominator = pow10(price.scale) * per;
  return { currency, exponent, minorUnits: divideRounded(numerator, denominator, mode) };
}

export function zeroMoney(currency: string, exponent: number): Money {
  return { currency, exponent, minorUnits: 0n };
}

function sameShape(a: Money, b: Money, operation: string): void {
  if (a.currency !== b.currency || a.exponent !== b.exponent) {
    throw new RateCardError(
      `${operation} was asked to combine ${a.currency} (exponent ${a.exponent}) with ${b.currency} (exponent ${b.exponent}). Adding minor units across currencies produces a number with no meaning, and there is no exchange rate in this library to convert with. Keep one currency per rate card and convert outside it.`,
      'badInput',
      { left: a.currency, right: b.currency },
    );
  }
}

export function addMoney(a: Money, b: Money): Money {
  sameShape(a, b, 'addMoney');
  return { currency: a.currency, exponent: a.exponent, minorUnits: a.minorUnits + b.minorUnits };
}

export function subtractMoney(a: Money, b: Money): Money {
  sameShape(a, b, 'subtractMoney');
  return { currency: a.currency, exponent: a.exponent, minorUnits: a.minorUnits - b.minorUnits };
}

/** Renders minor units as a major-unit decimal string, with no currency code. */
export function formatMoney(money: Money): string {
  const negative = money.minorUnits < 0n;
  const magnitude = negative ? -money.minorUnits : money.minorUnits;
  const sign = negative ? '-' : '';
  if (money.exponent === 0) return `${sign}${magnitude.toString()}`;
  const divisor = pow10(money.exponent);
  const whole = magnitude / divisor;
  const fraction = (magnitude % divisor).toString().padStart(money.exponent, '0');
  return `${sign}${whole.toString()}.${fraction}`;
}

/** Whole units of usage, or of the divisor on a rate. */
export function toWholeUnits(value: unknown, label: string, allowZero: boolean): bigint {
  let units: bigint;
  if (typeof value === 'bigint') {
    units = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new RateCardError(
        `${label} was ${String(value)}, which is not a whole number. A fractional quantity has no single correct rounding: half a request might be billed as one or as none, and the choice belongs to whoever defined the unit, not to this library. Express the usage in a smaller unit (milliseconds instead of seconds, bytes instead of gigabytes) so that it is a whole number, or pass a bigint.`,
        'badInput',
        { label, value },
      );
    }
    if (!Number.isSafeInteger(value)) {
      throw new RateCardError(
        `${label} was ${value}, which is past Number.MAX_SAFE_INTEGER, so it can no longer be counted by one and neighbouring values are indistinguishable. Pass a bigint instead; this library holds quantities as bigint throughout for exactly this reason.`,
        'badInput',
        { label, value },
      );
    }
    units = BigInt(value);
  } else {
    throw new RateCardError(
      `${label} was ${value === null ? 'null' : typeof value}, but it must be a whole number or a bigint.`,
      'badInput',
      { label },
    );
  }
  if (units < 0n || (units === 0n && !allowZero)) {
    throw new RateCardError(
      `${label} was ${units.toString()}, but it must be ${allowZero ? 'zero or greater' : 'greater than zero'}. A negative quantity turns a charge into a credit without any record that a credit was intended, which is exactly the kind of sign error that reaches a customer before it reaches a test.`,
      'badInput',
      { label, value: units.toString() },
    );
  }
  return units;
}
