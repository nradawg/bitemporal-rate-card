/**
 * bitemporal-rate-card: price usage on two clocks, the one the usage
 * happened on and the one the billing system learned prices on.
 *
 * A resolver with a single time axis prices March against whatever the card
 * says at the moment it is asked. That is right the first time and wrong
 * every time after. March's 1.2 billion input tokens invoiced on 1 April at
 * 15.00 per million are 18,000.00. Re-run the same period on 20 April,
 * after somebody appended a price cut with its effective date mis-set to
 * 1 March, and the same code returns 3,600.00. No path notices. The 14,400
 * difference leaves as a credit memo produced by a fully green test suite,
 * because from the resolver's point of view nothing went wrong: it was
 * asked what March costs and it answered.
 *
 * The deeper problem is that two edits with opposite meanings arrive as the
 * same row. A correction, say a 1.50 that should have been 15.00 and is
 * fixed three days later, must reprice usage that has already been
 * invoiced. A change, a genuine price cut, must not. Both are a new row
 * with a past effective date, and one axis cannot tell them apart.
 *
 * So there are two. `effectiveFrom` says which usage a price governs.
 * `knownFrom` says when the billing system could first see that row, and it
 * never moves backwards. With both, the card can answer what it would have
 * said on 1 April, which is the question that separates re-running a period
 * from restating it. Corrections supersede rather than replace, so the
 * superseded row is still readable at the knowledge instants where it was
 * in force. Issued invoices seal their period, and a schedule row that
 * would move the price under a seal is refused outright rather than applied
 * quietly.
 */

export { RateCardError } from './errors.js';
export type { RateCardErrorCode } from './errors.js';

export { toInstant, formatInstant } from './time.js';
export type { Instant, InstantInput } from './time.js';

export {
  parseDecimal,
  divideRounded,
  costOf,
  addMoney,
  subtractMoney,
  zeroMoney,
  formatMoney,
  toWholeUnits,
  pow10,
} from './money.js';
export type { Decimal, Money, RoundingMode } from './money.js';

export { BitemporalRateCard } from './card.js';
export type {
  AssertionKind,
  RateAssertion,
  RateCardOptions,
  RateStep,
  ResolvedRate,
  ScheduleInput,
  CorrectionInput,
  CorrectionResult,
  RevocationInput,
  RevocationResult,
  Seal,
} from './card.js';

export { priceUsage, InvoiceLedger } from './billing.js';
export type {
  Invoice,
  PricedLine,
  PricingResult,
  RestatedLine,
  Restatement,
  UsageRecord,
} from './billing.js';
