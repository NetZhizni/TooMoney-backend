const schema = 'fin'

/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined

/**
 * A receipt paid in another currency than its account's (a lei receipt paid
 * with a hryvnia card) keeps both sides of the payment:
 *   - `total` — the receipt's TOTAL, in the receipt's own currency
 *     (`receipts.currency`), as printed. Null for a receipt put together by
 *     hand from existing operations.
 *   - `charged_amount` — what the bank actually took, in the paying account's
 *     currency, as read off the statement. Null when the two currencies are
 *     the same.
 * Neither is a converted figure: the rate is never stored, the frontend
 * derives it as charged_amount / total. Both nullable, nothing to backfill —
 * a receipt saved before this has `currency` equal to its account's, which
 * already means "no conversion".
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns({ schema, name: 'receipts' }, {
    total: { type: 'numeric(14,2)' },
    charged_amount: { type: 'numeric(14,2)' },
  })
}

export const down = (pgm) => {
  pgm.dropColumns({ schema, name: 'receipts' }, ['total', 'charged_amount'])
}
