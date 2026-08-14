/**
 * Every refusal in this library is a `RateCardError` carrying a code.
 *
 * The codes exist because the caller usually has to do something different
 * for each one, and matching on message text is a trap. `sealedPeriod`
 * means a human has to decide whether a restatement is owed;
 * `retroactiveSchedule` means the caller has to say which of two edits
 * they meant; `noRate` means the usage cannot be priced at all.
 */
export type RateCardErrorCode =
  | 'badInput'
  | 'retroactiveSchedule'
  | 'sealedPeriod'
  | 'nonMonotonicKnowledge'
  | 'duplicateEffectiveDate'
  | 'noRate'
  | 'ambiguousRate'
  | 'unknownAssertion'
  | 'unknownInvoice'
  | 'duplicateInvoice'
  | 'staleKnowledge'
  | 'invariant';

export class RateCardError extends Error {
  constructor(
    message: string,
    readonly code: RateCardErrorCode,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'RateCardError';
  }
}
