import pg from '#util/pg'
import { isUuid } from '#util/uuid'

/**
 * Batch lookups the hooks share — each one query for a whole batch, never
 * one per row (see engine.js's upsertMany). Table and column names are only
 * ever passed in from hook code, never from a request.
 */

/** The owner's base currency — the fallback for a record sent without one of its own. */
export async function baseCurrencyOf(ownerId) {
  const { rows } = await pg.query(`SELECT base_currency FROM app_settings WHERE user_id = $1`, [ownerId])
  return rows[0]?.base_currency ?? 'UAH'
}

/** id -> current currency, for the rows among `ids` that exist (and, with `ownerId`, belong to them). */
export async function currentCurrencies(table, ids, ownerId) {
  const valid = ids.filter(isUuid)
  if (!valid.length) return new Map()
  const { rows } = ownerId
    ? await pg.query(`SELECT id, currency FROM ${table} WHERE id = ANY($1::uuid[]) AND owner_id = $2 AND deleted_at IS NULL`, [valid, ownerId])
    : await pg.query(`SELECT id, currency FROM ${table} WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [valid])
  return new Map(rows.map((row) => [row.id, row.currency]))
}

/** The ids among `ids` that at least one active transaction references through any of `columns`. */
export async function idsWithOperations(ids, columns) {
  const valid = ids.filter(isUuid)
  if (!valid.length) return new Set()
  const match = columns.map((column) => `t.${column} = ref.id`).join(' OR ')
  const { rows } = await pg.query(
    `SELECT ref.id FROM unnest($1::uuid[]) AS ref(id)
     WHERE EXISTS (SELECT 1 FROM transactions t WHERE (${match}) AND t.deleted_at IS NULL)`,
    [valid],
  )
  return new Set(rows.map((row) => row.id))
}

/** category id -> its currency, or its parent's for a subcategory (which never stores one of its own). */
async function categoryCurrencies(ids) {
  const valid = ids.filter(isUuid)
  if (!valid.length) return new Map()
  const { rows } = await pg.query(
    `SELECT c.id, COALESCE(c.currency, p.currency) AS currency
     FROM categories c LEFT JOIN categories p ON p.id = c.parent_id
     WHERE c.id = ANY($1::uuid[])`,
    [valid],
  )
  return new Map(rows.map((row) => [row.id, row.currency]))
}

/** id -> { to_amount, to_currency } as stored now, for the rows among `ids` of `table` that exist. */
async function storedSecondAmounts(table, ids) {
  const valid = ids.filter(isUuid)
  if (!valid.length) return new Map()
  const { rows } = await pg.query(`SELECT id, to_amount, to_currency FROM ${table} WHERE id = ANY($1::uuid[])`, [valid])
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * Resolves `toCurrency` (the currency `toAmount` is in) for a batch of rows
 * of `table` — transactions or recurring templates. A current client always
 * sends it with `toAmount`. A client from before the field existed sends
 * `toAmount` alone, meaning, as it always did, "in the destination account's
 * currency" for a transfer, "in the category's" for an expense/income:
 *   - an edit that leaves that amount as stored keeps the currency already
 *     stored with it (only the note changed, say) — the category may have
 *     moved to another currency since;
 *   - otherwise it's read off the account/category as they are now.
 * Without `toAmount` there's no second amount, so no currency for it either.
 * A few queries for the whole batch, and none at all when every row says.
 */
export async function toCurrencyResolver(table, items) {
  const unresolved = items.filter((body) => body.toAmount != null && !body.toCurrency)
  const stored = await storedSecondAmounts(table, unresolved.map((body) => body.id))
  const accountCurrency = await currentCurrencies(
    'accounts',
    unresolved.filter((body) => body.type === 'transfer').map((body) => body.toAccountId),
  )
  const categoryCurrency = await categoryCurrencies(
    unresolved.filter((body) => body.type !== 'transfer').map((body) => body.categoryId),
  )
  return (body) => {
    if (body.toAmount == null) return null
    if (body.toCurrency) return body.toCurrency
    const before = isUuid(body.id) ? stored.get(body.id.toLowerCase()) : undefined
    if (before?.to_currency && Number(before.to_amount) === Number(body.toAmount)) return before.to_currency
    const [id, currencies] = body.type === 'transfer' ? [body.toAccountId, accountCurrency] : [body.categoryId, categoryCurrency]
    return (isUuid(id) && currencies.get(id.toLowerCase())) || null
  }
}

/**
 * An account's currency is baked into every transaction already booked
 * against it (amounts are stored in that currency, not converted — see the
 * frontend's Transaction.amount), so changing it retroactively would
 * silently reinterpret all of that history. (A category's isn't: an
 * operation keeps the currency of its category-side amount in toCurrency.)
 */
export function currencyLockedError(message) {
  const error = new Error(message)
  error.status = 400
  error.reason = 'currencyLocked'
  return error
}

/**
 * Refused by a hook's beforeRemove: every operation booked against an
 * account or category counts toward some account's balance, so deleting the
 * record either takes those operations along (and silently rewrites the
 * balances on the other side of every transfer, another member's included)
 * or orphans them. Only an unused one can go — the client offers archiving
 * or merging into another record instead.
 */
export function inUseError(message) {
  const error = new Error(message)
  error.status = 409
  error.reason = 'inUse'
  return error
}

/** beforeRemove for an entity whose records operations point at through `columns`: every id still in use is refused. */
export function refuseInUse(columns, message) {
  return async ({ ids }) => {
    const used = await idsWithOperations(ids, columns)
    return new Map([...used].map((id) => [id, inUseError(message)]))
  }
}
