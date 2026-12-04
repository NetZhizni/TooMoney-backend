const schema = 'fin'

/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined

/**
 * `to_currency` — the currency `to_amount` is in, stored right next to it on
 * transactions and recurring templates. Until now it was never stored: it was
 * read off the destination account (a transfer) or the category (an
 * expense/income) every time, which is exactly why a category's currency
 * couldn't change once it had operations — every `to_amount` already filed
 * under it would have silently been re-read in the new currency. With the
 * currency kept on the operation itself, a category is free to change
 * currency (someone who moved abroad now buys groceries in another one), and
 * each operation keeps saying what it actually recorded.
 *
 * Backfill, in this order:
 *   1. A top-level category still without a currency of its own (saved
 *      before it was mandatory) gets one now — the currency most of its
 *      operations are in, else the owner's base currency — the same rule
 *      sync/hooks/categories.js applies on its next write anyway. Step 3
 *      needs one to read.
 *   2. A transfer's to_currency is its destination account's currency.
 *   3. An expense/income's is its category's currency (the parent's, should
 *      category_id ever point at a subcategory).
 * Every one of these is exact, not a guess: until this migration neither an
 * account's nor a category's currency could change while it had operations.
 * Only rows that actually carry a to_amount get one. Each touched row's
 * updated_at moves, so every client's next delta pull brings the new value
 * down; client_updated_at stays, so no device's own pending edit loses a
 * conflict to this.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns({ schema, name: 'transactions' }, {
    to_currency: { type: 'text' },
  })
  pgm.addColumns({ schema, name: 'recurring_templates' }, {
    to_currency: { type: 'text' },
  })

  pgm.sql(`
    UPDATE ${schema}.categories c
    SET currency = COALESCE(
          (SELECT t.currency FROM ${schema}.transactions t
           WHERE t.category_id = c.id AND t.deleted_at IS NULL
           GROUP BY t.currency
           ORDER BY COUNT(*) DESC
           LIMIT 1),
          (SELECT s.base_currency FROM ${schema}.app_settings s WHERE s.user_id = c.owner_id),
          'UAH'
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE c.parent_id IS NULL AND c.currency IS NULL AND c.deleted_at IS NULL
  `)

  for (const table of ['transactions', 'recurring_templates']) {
    pgm.sql(`
      UPDATE ${schema}.${table} r
      SET to_currency = a.currency, updated_at = CURRENT_TIMESTAMP
      FROM ${schema}.accounts a
      WHERE a.id = r.to_account_id
        AND r.type = 'transfer' AND r.to_amount IS NOT NULL AND r.to_currency IS NULL AND r.deleted_at IS NULL
    `)
    pgm.sql(`
      UPDATE ${schema}.${table} r
      SET to_currency = COALESCE(c.currency, p.currency), updated_at = CURRENT_TIMESTAMP
      FROM ${schema}.categories c
      LEFT JOIN ${schema}.categories p ON p.id = c.parent_id
      WHERE c.id = r.category_id
        AND r.type <> 'transfer' AND r.to_amount IS NOT NULL AND r.to_currency IS NULL AND r.deleted_at IS NULL
    `)
  }
}

export const down = (pgm) => {
  pgm.dropColumns({ schema, name: 'transactions' }, ['to_currency'])
  pgm.dropColumns({ schema, name: 'recurring_templates' }, ['to_currency'])
}
