import engine from '#sync/engine'
import { camelizeKeys } from '#util/caseConvert'
import { extractReceiptFromImage } from '#util/gemini'
import { resolveLocale } from '#util/locale'

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
// ~6MB decoded (base64 is ~4/3 of that) — generous for a phone photo, well
// under anything a proxy in front of this API would allow through anyway.
const MAX_BASE64_LENGTH = 8_000_000
// The most operations one scan turns into. Lines are already grouped by
// category, so a receipt rarely comes near it — but the groups beyond it are
// merged into one uncategorized operation (see capOperations), never dropped:
// a dropped group is money missing from the receipt that nothing would notice.
const MAX_OPERATIONS = 10
const MAX_SUGGESTED_NAME_LENGTH = 40

// `.message` тут — англійською, лише для логів/дебагу (нею ж наповнюється
// JSON-відповідь middleware/error.js). Показ користувачу йде за `.code`:
// фронтенд підбирає локалізований текст за ним (див. frontend's
// i18n/locales/*.ts, ключі receipts.scanErrors.*), а не парсить .message.
const badRequest = (message, code, data) => {
  const error = new Error(message)
  error.status = 400
  error.code = code
  if (data) error.data = data
  throw error
}

/** Приймає як голий base64, так і data URL (`data:image/jpeg;base64,...`) з фронтенду. */
function normalizeImage(image, mimeTypeHint) {
  if (typeof image !== 'string' || !image) badRequest('Receipt photo is required', 'RECEIPT_IMAGE_REQUIRED')
  const dataUrlMatch = image.match(/^data:([^;]+);base64,(.+)$/s)
  const base64 = dataUrlMatch ? dataUrlMatch[2] : image
  const mimeType = mimeTypeHint || dataUrlMatch?.[1] || 'image/jpeg'
  if (!ALLOWED_MIME_TYPES.includes(mimeType)) {
    badRequest(`Unsupported photo format: ${mimeType}`, 'RECEIPT_UNSUPPORTED_FORMAT', { mimeType })
  }
  if (base64.length > MAX_BASE64_LENGTH) {
    badRequest('Photo is too large — try compressing or cropping it', 'RECEIPT_IMAGE_TOO_LARGE')
  }
  return { base64, mimeType }
}

// A long receipt comes as its parts, top to bottom (`parts`): the app cuts a
// tall screenshot so that every part stays legible, where the whole of it,
// shrunk to one picture, would not be. `image` then still holds the whole
// receipt in one picture, for servers from before parts, and is ignored.
const MAX_PARTS = 10
const MAX_TOTAL_BASE64_LENGTH = 24_000_000 // under express.json's 32mb

/** The photos to read, as `{ base64, mimeType }`: the parts of a long receipt, or the one photo. */
export function normalizeImages(body) {
  if (!Array.isArray(body?.parts) || !body.parts.length) return [normalizeImage(body?.image, body?.mimeType)]
  if (body.parts.length > MAX_PARTS) badRequest(`At most ${MAX_PARTS} parts of a receipt`, 'RECEIPT_IMAGE_TOO_LARGE')
  const images = body.parts.map((part) => normalizeImage(part?.image, part?.mimeType))
  if (images.reduce((sum, { base64 }) => sum + base64.length, 0) > MAX_TOTAL_BASE64_LENGTH) {
    badRequest('Photo is too large — try compressing or cropping it', 'RECEIPT_IMAGE_TOO_LARGE')
  }
  return images
}

// Чеки старші за це — практично завжди не "стара покупка", а Gemini
// переплутала цифру в році/даті на нечіткому фото (типово 2026 -> 2020).
// Такі значення відкидаємо як нерозпізнані, а не довіряємо їм наосліп.
const MAX_RECEIPT_AGE_DAYS = 90

/** "YYYY-MM-DD" з чека -> epoch ms; невалідне, майбутнє або неправдоподібно старе значення -> null (фронт сам підставить "сьогодні"). */
function parseReceiptDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null
  const ms = Date.parse(dateStr)
  if (!Number.isFinite(ms)) return null
  const now = Date.now()
  if (ms > now) return null
  if (now - ms > MAX_RECEIPT_AGE_DAYS * 24 * 60 * 60 * 1000) return null
  return ms
}

// What Gemini sometimes returns instead of an ISO code, despite being asked
// for one — matched case-insensitively, after trimming.
const CURRENCY_ALIASES = {
  lei: 'RON',
  leu: 'RON',
  грн: 'UAH',
  'грн.': 'UAH',
  '₴': 'UAH',
  zł: 'PLN',
  zl: 'PLN',
  '€': 'EUR',
  euro: 'EUR',
  '$': 'USD',
  '£': 'GBP',
  kč: 'CZK',
  ft: 'HUF',
  лв: 'BGN',
  'лв.': 'BGN',
  '₺': 'TRY',
}

/** An ISO 4217 code for whatever the model wrote as a currency, or null if it can't be told. */
export function normalizeCurrency(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  // Aliases first: "Lei" is three letters too, but not a code.
  const alias = CURRENCY_ALIASES[text.toLowerCase()]
  if (alias) return alias
  return /^[a-z]{3}$/i.test(text) ? text.toUpperCase() : null
}

/** A positive money figure rounded to cents, or null. */
function positiveAmount(value) {
  const amount = Math.round(Number(value) * 100) / 100
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

/**
 * A category Gemini proposes to create for an item: `{ name, parentId }`,
 * with `parentId` checked the same way categoryId is — an existing, active,
 * top-level category of the item's own kind, else null (a new top-level
 * category). No name, no suggestion.
 */
function normalizeSuggestion(suggestion, type, categoryById) {
  const name = typeof suggestion?.name === 'string' ? suggestion.name.trim().slice(0, MAX_SUGGESTED_NAME_LENGTH) : ''
  if (!name) return null
  const parent = suggestion?.parentId ? categoryById.get(suggestion.parentId) : undefined
  const parentId = parent && !parent.parentId && parent.kind === type ? parent.id : null
  return { name, parentId }
}

/** The active category already named `name` under `parentId` (top level when null), if Gemini proposed one that exists. */
function findExisting({ name, parentId }, type, categoryById) {
  const wanted = name.toLocaleLowerCase()
  for (const category of categoryById.values()) {
    if ((category.parentId ?? null) === parentId && category.kind === type && category.name?.trim().toLocaleLowerCase() === wanted) {
      return category
    }
  }
  return undefined
}

/**
 * Звіряє одну позицію чека від Gemini з реальними активними категоріями:
 * відкидає вигадані/архівні id, невірний kind (категорія витрат для
 * income-позиції й навпаки) та підкатегорію, що не належить обраній
 * категорії. Якщо модель повернула лише subcategoryId — відновлює categoryId
 * з його parentId. Повертає null, якщо сама сума невалідна (позицію відкидаємо).
 */
export function normalizeItem(item, categoryById) {
  const amount = positiveAmount(item?.amount)
  if (amount == null) return null

  const type = item?.type === 'income' ? 'income' : 'expense'

  let categoryId = item?.categoryId && categoryById.has(item.categoryId) ? item.categoryId : null
  let subcategoryId = item?.subcategoryId && categoryById.has(item.subcategoryId) ? item.subcategoryId : null

  // Модель інколи кладе id підкатегорії в categoryId — розбираємо це.
  if (categoryId && categoryById.get(categoryId).parentId) {
    subcategoryId ??= categoryId
    categoryId = categoryById.get(categoryId).parentId
  }
  if (subcategoryId) {
    const parentId = categoryById.get(subcategoryId).parentId
    if (!parentId) subcategoryId = null
    else if (!categoryId) categoryId = parentId
    else if (parentId !== categoryId) subcategoryId = null
  }
  if (categoryId && (!categoryById.has(categoryId) || categoryById.get(categoryId).kind !== type)) {
    categoryId = null
    subcategoryId = null
  }

  const name = typeof item?.name === 'string' ? item.name.trim() : ''

  // A suggestion is either a category for an item with none, or a
  // subcategory under the category an item landed in without one. One that
  // already exists is simply used.
  let suggestedCategory = subcategoryId ? null : normalizeSuggestion(item?.suggestedCategory, type, categoryById)
  if (categoryId && suggestedCategory?.parentId !== categoryId) suggestedCategory = null
  const existing = suggestedCategory && findExisting(suggestedCategory, type, categoryById)
  if (existing) {
    categoryId = existing.parentId ?? existing.id
    subcategoryId = existing.parentId ? existing.id : null
    suggestedCategory = null
  }

  return { type, amount, categoryId, subcategoryId, suggestedCategory, name }
}

const MAX_NOTE_LENGTH = 300

function toOperation({ names, ...op }) {
  return { ...op, amount: Math.round(op.amount * 100) / 100, note: names.join(', ').slice(0, MAX_NOTE_LENGTH) || null }
}

/**
 * Позиції з однаковими type + категорія + підкатегорія -> одна операція з
 * сумою й переліком назв. Позиції ще й розділяються за запропонованою
 * категорією (suggestedCategory), а не зливаються в одну купу: так
 * "Створити «Посуд»" чи "Створити «М'ясо»" під «Продуктами» в UI одразу
 * стосується саме посуду чи м'яса.
 */
function groupKey({ type, categoryId, subcategoryId, suggestedCategory: suggestion }) {
  const suggestionKey = suggestion ? `${suggestion.name.toLowerCase()}|${suggestion.parentId ?? ''}` : ''
  return `${type}|${categoryId ?? ''}|${subcategoryId ?? ''}|${suggestionKey}`
}

export function groupItems(items) {
  const groups = new Map()
  for (const item of items) {
    const suggestion = item.suggestedCategory
    const key = groupKey(item)
    let group = groups.get(key)
    if (!group) {
      group = {
        type: item.type,
        amount: 0,
        categoryId: item.categoryId,
        subcategoryId: item.subcategoryId,
        suggestedCategory: suggestion ?? null,
        names: [],
      }
      groups.set(key, group)
    }
    group.amount += item.amount
    if (item.name) group.names.push(item.name)
  }
  return [...groups.values()]
}

/**
 * The same groups with the subcategories proposed under a category dropped:
 * the lines of one category (and subcategory) that only differed by the
 * proposal merge back into one group.
 */
function dropSubcategorySuggestions(groups) {
  const merged = new Map()
  for (const group of groups) {
    const suggestedCategory = group.categoryId ? null : group.suggestedCategory
    const key = groupKey({ ...group, suggestedCategory })
    const target = merged.get(key)
    if (target) {
      target.amount += group.amount
      target.names.push(...group.names)
    } else {
      merged.set(key, { ...group, suggestedCategory, names: [...group.names] })
    }
  }
  return [...merged.values()]
}

/**
 * At most MAX_OPERATIONS operations: the groups past the limit are merged,
 * per type, into one operation with no category and their names in the note
 * — kept rather than dropped, so the operations still add up to the receipt.
 */
export function capOperations(groups, max = MAX_OPERATIONS) {
  // Too many: the subcategories proposed under a category go first, so its
  // lines stay in that category rather than lose it in the overflow.
  if (groups.length > max) groups = dropSubcategorySuggestions(groups)
  if (groups.length <= max) return groups.map(toOperation)
  const overflowTypes = new Set(groups.slice(max - 1).map((g) => g.type))
  const keep = groups.slice(0, max - overflowTypes.size)
  const merged = new Map()
  for (const group of groups.slice(keep.length)) {
    let target = merged.get(group.type)
    if (!target) {
      target = { type: group.type, amount: 0, categoryId: null, subcategoryId: null, suggestedCategory: null, names: [] }
      merged.set(group.type, target)
    }
    target.amount += group.amount
    target.names.push(...group.names)
  }
  return [...keep, ...merged.values()].map(toOperation)
}

/**
 * POST /api/receipts/scan — фото чека -> список розпізнаних "операцій".
 *
 * На відміну від решти POST /api/* (див. sync/router.js) тут НІЧОГО не
 * пишеться в БД: рахунок оплати (валюта, курс до базової валюти) і саме
 * рішення "зберегти/відредагувати/відкинути" кожну операцію — це виключно
 * фронтенд-логіка (той самий шлях, що й ручне створення операції — див.
 * TransactionFormModal.vue/submit() і stores/transactions.ts), той самий
 * offline-first outbox, той самий клієнтський uuidv7. Бекенд тут — лише
 * "фотографія -> розпізнаний чернетковий список", звірений із реальними
 * категоріями, щоб фронту не доводилось самому валідувати вигадані id.
 */
const scanReceipt = async (req, { signal } = {}) => {
  const images = normalizeImages(req.body)
  const locale = resolveLocale(req)

  const rawCategories = await engine.listRows({ entity: 'categories' })
  const categories = camelizeKeys(rawCategories).filter((c) => !c.archived)
  const categoryById = new Map(categories.map((c) => [c.id, c]))

  // `signal` — the app closed the scan (see routers/wrap.js): Gemini stops being asked.
  const parsed = await extractReceiptFromImage({ images, categories, locale, signal })

  const items = (Array.isArray(parsed?.items) ? parsed.items : [])
    .map((item) => normalizeItem(item, categoryById))
    .filter(Boolean)
  const operations = capOperations(groupItems(items))

  if (!operations.length) {
    const error = new Error('Could not recognize any operation in the photo. Try a different photo or enter it manually.')
    error.status = 422
    error.code = 'RECEIPT_NO_OPERATIONS_DETECTED'
    throw error
  }

  // Checking the items against TOTAL is the frontend's job (it shows what's
  // missing) — here the figures are only cleaned up.
  const currency = normalizeCurrency(parsed?.currency)
  const chargedCurrency = normalizeCurrency(parsed?.chargedCurrency)
  const chargedAmount = chargedCurrency && chargedCurrency !== currency ? positiveAmount(parsed?.chargedAmount) : null

  return {
    merchant: parsed?.merchant ?? null,
    date: parseReceiptDate(parsed?.date),
    currency,
    total: positiveAmount(parsed?.total),
    chargedAmount,
    chargedCurrency: chargedAmount != null ? chargedCurrency : null,
    operations,
  }
}

export default scanReceipt
