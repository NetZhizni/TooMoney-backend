import axios from 'axios'
import { languageNameFor } from '#util/locale'

const API_URL = 'https://generativelanguage.googleapis.com/v1beta/models'

// Моделі free tier, що читають фото і віддають JSON за схемою, у тому
// порядку, в якому їх пробуємо: щойно поточна відмовляє (429 — вичерпаний
// ліміт, 404 — знята, 503 — перевантажена, таймаут) — переходимо до
// наступної, замість одразу віддавати користувачу помилку.
//
// Підібрано заміром (грудень 2026): кожну модель прогнано на справжньому
// чеку і п'яти синтетичних (UAH, RON зі знижками, PLN, 30 позицій, EUR з
// DCC). Ці чотири розпізнали все — позиції, суми зі знижками, TOTAL, дату,
// валюту — за 2–18 с. Відкинуті: gemini-4-hydrogen (жодної відповіді: 503
// через 10–228 с або таймаут), gemini-3.6/3.7/3.8-flash (так само точні,
// але 6–45 с і часті 503 "high demand"), gemma-4 (25–130 с, помилки в
// сумах), gemini-2.5-* і gemini-4-argon (404), pro/omni/neon/carbon (на
// free tier ліміт вичерпаний одразу).
//
// Останньою має лишатися модель із найбільшим лімітом: саме її помилку (429
// з retryDelay) бачить користувач, коли вичерпано всі.
const MODELS = [
  'gemini-3-flash-preview', // 5 RPM / 20 RPD; 3–11 с, найточніша з категоріями
  'gemini-4-helium', // 5–12 с
  'gemini-3.1-flash-lite', // 15 RPM / 500 RPD; 2–18 с
  'gemini-3.5-flash-lite', // 15 RPM / 500 RPD; 2–8 с
]

// Одна модель — не довше за ATTEMPT_TIMEOUT_MS: моделі зі списку відповідають
// за 2–18 с навіть на чек із 30 позицій, тож довше — це перевантажена модель,
// і чекати на неї марно (503 "high demand" приходив і через 58, і через 228 с).
// Увесь скан — не довше за SCAN_DEADLINE_MS, хоч скільки моделей відмовило:
// інакше користувач чекає хвилинами, а проксі перед API обриває запит раніше,
// ніж бекенд відповість. На спробу, якій лишилось менше MIN_ATTEMPT_MS, не
// варто й починати.
const ATTEMPT_TIMEOUT_MS = 40_000
const SCAN_DEADLINE_MS = 90_000
const MIN_ATTEMPT_MS = 5_000

// Повтор на тій самій моделі — лише для 500 (справді минущий збій). 503
// "high demand" навмисно ні: перевантаження триває хвилинами, і повтори на
// тій самій моделі лише додають очікування — одразу наступна модель. 429
// (вичерпана квота), 404 і таймаут теж ідуть одразу далі.
const MAX_ATTEMPTS = 2
const RETRYABLE_STATUSES = new Set([500])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * При 429 Gemini повертає в error.details структуру RetryInfo з полем
 * retryDelay (напр. "32.255677682s") — скільки реально треба почекати перед
 * повтором. Це не наближення, а точне число від самого Google.
 */
function parseRetryDelaySeconds(cause) {
  const details = cause.response?.data?.error?.details
  const retryInfo = details?.find((d) => d['@type']?.includes('RetryInfo'))
  const seconds = parseFloat(retryInfo?.retryDelay)
  return Number.isFinite(seconds) ? seconds : null
}

/**
 * Один виклик generateContent до конкретної моделі, не довше за
 * ATTEMPT_TIMEOUT_MS і не пізніше за `deadline` (epoch ms) усього скану.
 * Повторює лише 500 (див. RETRYABLE_STATUSES); усе інше кидає одразу — рішення
 * "спробувати наступну модель" приймає виклик вище, в extractReceiptFromImage.
 */
async function callModel(model, body, apiKey, deadline) {
  for (let attempt = 1; ; attempt++) {
    // axios вважає timeout: 0 "без таймауту", тож не менше 1 мс.
    const timeout = Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, deadline - Date.now()))
    try {
      return await axios.post(`${API_URL}/${model}:generateContent`, body, {
        params: { key: apiKey },
        timeout,
      })
    } catch (cause) {
      const backoffMs = 500 + Math.random() * 250
      const retryable = RETRYABLE_STATUSES.has(cause.response?.status)
      if (retryable && attempt < MAX_ATTEMPTS && deadline - Date.now() - backoffMs >= MIN_ATTEMPT_MS) {
        await sleep(backoffMs)
        continue
      }
      throw cause
    }
  }
}

/**
 * Категорії в промпті йдуть під короткими id (c1, c2, …), а не під своїми
 * UUID: модель переписує id у відповідь для кожної позиції, і довгі UUID
 * flash-lite моделі регулярно псували (брали шматок сусіднього id — такий id
 * scanReceipt.js відкидає, і позиція лишається без категорії), а самі UUID
 * роздували відповідь приблизно на 40 % — і час її генерації разом із нею.
 * Категорія, чий батько не в списку (архівний), зберігає його справжній id:
 * тоді вона, як і раніше, не потрапляє в промпт.
 */
export function aliasCategories(categories) {
  const aliasOf = new Map(categories.map((c, i) => [c.id, `c${i + 1}`]))
  const idOf = new Map([...aliasOf].map(([id, alias]) => [alias, id]))
  const aliased = categories.map((c) => ({
    ...c,
    id: aliasOf.get(c.id),
    parentId: c.parentId ? (aliasOf.get(c.parentId) ?? c.parentId) : null,
  }))
  return { aliased, idOf }
}

/**
 * Відповідь моделі з короткими id категорій, поверненими у справжні. Те, що
 * не є коротким id, лишається як є — його відкине звірка в scanReceipt.js.
 */
export function unaliasCategories(parsed, idOf) {
  if (!Array.isArray(parsed?.items)) return parsed
  const real = (value) => (typeof value === 'string' && idOf.get(value.trim())) || value
  const items = parsed.items.map((item) => {
    if (!item || typeof item !== 'object') return item
    const suggestion = item.suggestedCategory
    return {
      ...item,
      categoryId: real(item.categoryId),
      subcategoryId: real(item.subcategoryId),
      suggestedCategory: suggestion && typeof suggestion === 'object' ? { ...suggestion, parentId: real(suggestion.parentId) } : suggestion,
    }
  })
  return { ...parsed, items }
}

/**
 * Строгий JSON-контракт відповіді (Gemini's `responseSchema`, OpenAPI-підмножина)
 * — модель зобов'язана повернути рівно цю форму, без markdown-обгортки й вигаданих
 * полів, тож нижче (receipt/scanReceipt.js) достатньо лише звірити categoryId
 * з реальним списком категорій, а не парсити довільний текст.
 */
const RECEIPT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    merchant: {
      type: 'STRING',
      nullable: true,
      description: 'Store/merchant name, if visible on the receipt',
    },
    date: {
      type: 'STRING',
      nullable: true,
      description: 'Receipt date in YYYY-MM-DD format, if visible',
    },
    currency: {
      type: 'STRING',
      nullable: true,
      description: 'ISO 4217 code of the currency the receipt is in (RON for "Lei", UAH for "грн", PLN for "zł"), if it can be told',
    },
    total: {
      type: 'NUMBER',
      nullable: true,
      description: 'The receipt TOTAL to pay, exactly as printed, in the receipt currency — not a VAT line and not a subtotal',
    },
    // Dynamic currency conversion: some terminals print the amount charged
    // in the card's currency too ("Amount in UAH 1113.55") — when they do,
    // the app can fill in "Charged" by itself instead of asking for it.
    chargedAmount: {
      type: 'NUMBER',
      nullable: true,
      description: 'Amount charged in the card currency, only if the receipt itself prints it (DCC), else null',
    },
    chargedCurrency: {
      type: 'STRING',
      nullable: true,
      description: 'ISO 4217 code of chargedAmount, or null',
    },
    // Позиції чека по одній, кожна зі своєю категорією — групування в
    // операції робить уже scanReceipt.js (детерміновано), а не модель:
    // коли групувати просили саму модель, вона регулярно зводила весь чек
    // (напр. кава + круасан) в одну операцію з однією категорією.
    items: {
      type: 'ARRAY',
      description: 'Every line item of the receipt, one entry per item, each classified on its own',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'Item/service name as printed on the receipt' },
          amount: {
            type: 'NUMBER',
            description: 'Final price actually paid for this line (after its discount), a positive number',
          },
          type: { type: 'STRING', enum: ['expense', 'income'] },
          categoryId: {
            type: 'STRING',
            nullable: true,
            description: 'id of a top-level category from the list below, or null',
          },
          subcategoryId: {
            type: 'STRING',
            nullable: true,
            description: 'id of a subcategory (child of categoryId) from the list below, or null',
          },
          // What the app offers to create: a category for an item none of
          // the listed ones fit, or a subcategory under the broad category an
          // item landed in (see scanReceipt.js's normalizeSuggestion).
          suggestedCategory: {
            type: 'OBJECT',
            nullable: true,
            description: 'A new category to offer for this item: when categoryId is null, or a subcategory of its own categoryId when it has no subcategoryId (rule 11); else null',
            properties: {
              name: { type: 'STRING', description: 'Short category name' },
              parentId: {
                type: 'STRING',
                nullable: true,
                description: 'id of an existing top-level category the new one belongs under as a subcategory, or null for a new top-level category',
              },
            },
            required: ['name', 'parentId'],
            propertyOrdering: ['name', 'parentId'],
          },
        },
        required: ['name', 'amount', 'type', 'categoryId', 'subcategoryId', 'suggestedCategory'],
        propertyOrdering: ['name', 'amount', 'type', 'categoryId', 'subcategoryId', 'suggestedCategory'],
      },
    },
  },
  required: ['items'],
  propertyOrdering: ['merchant', 'date', 'currency', 'total', 'chargedAmount', 'chargedCurrency', 'items'],
}

/**
 * Формує компактний, читабельний для моделі список категорій — топ-рівень і
 * вкладені підкатегорії разом, окремо за kind, щоб Gemini бачив і id (для
 * відповіді), і людську назву/ієрархію (щоб вибрати правильну).
 */
function formatCategoriesForPrompt(categories) {
  const byKind = { expense: [], income: [] }
  const topById = new Map()
  for (const c of categories) {
    if (!c.parentId) {
      topById.set(c.id, c)
      byKind[c.kind]?.push(c)
    }
  }
  const lines = []
  for (const kind of ['expense', 'income']) {
    lines.push(kind === 'expense' ? 'Expense categories:' : 'Income categories:')
    for (const top of byKind[kind]) {
      lines.push(`- ${top.id} | ${top.name}`)
      for (const sub of categories) {
        if (sub.parentId === top.id) lines.push(`  - ${sub.id} | ${sub.name}`)
      }
    }
  }
  return lines.join('\n')
}

/**
 * Інструкції для Gemini навмисно англійською незалежно від locale — це
 * текст ДЛЯ МОДЕЛІ (не для користувача), а англійською вона розуміє
 * інструкції найнадійніше. "Локаль" тут впливає лише на мову згенерованого
 * тексту (name нерозбірливої позиції, п.7 нижче) — саме це користувач і бачить.
 */
function buildPrompt(categories, locale) {
  const languageName = languageNameFor(locale)
  return `You are reading a photo of a retail/purchase receipt for a family finance-tracking app.

Task:
1. List EVERY item/service on the receipt as a separate entry in "items" — do not merge or group items, even if they look related. Grouping is done later by the app.
2. Classify EACH item independently, as if it were the only item on the receipt. Read its name in the receipt's own language first — names are often abbreviated, and some words mislead (Romanian "fructe de mare" is seafood, not fruit). Different items on one receipt very often belong to different categories (e.g. a coffee drink -> a coffee/cafe category, a croissant or bread -> groceries/food) — never copy one item's category onto the others.
3. For each item, first check whether one of the SUBCATEGORIES listed below matches it precisely — subcategories are more specific than their parent, so prefer a matching subcategory whenever one fits, and only fall back to a bare parent category when no subcategory applies. Use ONLY ids from the list below (never invent one). If you pick a subcategory, return BOTH its parent categoryId AND the subcategoryId. If nothing fits, set categoryId and subcategoryId to null.
4. amount — a positive number: the final price actually paid for that line (after the line's discount, e.g. if 33.90 is crossed out and 20.34 is shown, use 20.34). A discount is often printed as its own line right under the item (DISCOUNT / REDUCERE / RABAT / RABATT / SLEVA / ЗНИЖКА / СКИДКА, usually with a minus, e.g. "DISCOUNT 22.49-"): subtract it from that item's amount (29.99 with "DISCOUNT 22.49-" under it -> 7.50) and never list the discount line as an item. Don't include crossed-out prices, subtotals, totals, cashback or bonus lines as items. Check yourself: the items' amounts should add up to "total" (rule 9); if they add up to more, look again for discount lines you missed.
5. type — "expense" for an ordinary purchase (almost always), "income" only if this is clearly a refund/return receipt.
6. Don't invent amounts or items that aren't visible in the photo. If the photo is unclear, do your best with what's legible.
7. "name" — the item name as printed on the receipt (no translation needed). Only if it isn't legible, write a short generic name in ${languageName}.
8. "currency" — the ISO 4217 code of the currency the receipt is in, normalized from whatever is printed: "Lei"/"RON" -> RON, "грн"/"₴" -> UAH, "zł" -> PLN, "€" -> EUR, "Kč" -> CZK, "Ft" -> HUF. Use the merchant's country if no currency is printed at all. null only if there is no way to tell.
9. "total" — the final TOTAL to pay, as printed (TOTAL / SUMA / ВСЬОГО / РАЗОМ / TOTAL DE PLATA). Not a VAT/TVA/ПДВ line, not a subtotal before a discount, not the cash tendered or the change. null if not visible.
10. "chargedAmount"/"chargedCurrency" — only if the receipt or the card slip itself prints the amount converted into the card's currency (dynamic currency conversion, e.g. "Amount in UAH 1113.55"). Otherwise both null. Never compute it yourself.
11. "suggestedCategory" — a category the app offers to create, so the user can add it in one tap. "name" — a short (1–3 words) name in ${languageName}, as general as a category should be (e.g. "Household goods", not the product's name). Give items that belong together the same name, and never propose a name the list below already has under the same parent. Two cases:
   a) An item whose categoryId is null: prefer making the new category a subcategory of an existing top-level category it logically belongs under — then "parentId" is that category's id (same kind — expense or income — as the item). Only if none fits, "parentId" is null.
   b) An item you put in a broad top-level category with no subcategoryId, because none of its listed subcategories fits (groceries, household, health…): propose a subcategory of THAT category — "parentId" is the item's own categoryId — that splits it the way a family would want to track it, e.g. groceries into "Meat and fish", "Vegetables and fruit", "Dairy", "Tea and coffee". Keep these few and broad. null if the category doesn't need splitting (one taxi ride, one cinema ticket), and null rather than a catch-all like "Other groceries" or "Miscellaneous" — the category itself already is that.
   For an item with a subcategoryId, suggestedCategory is null.

${formatCategoriesForPrompt(categories)}

Return the answer strictly following the given JSON schema.`
}

/**
 * Викликає Gemini (multimodal) з фото чека + списком категорій, повертає
 * розпарсений JSON-об'єкт за RECEIPT_SCHEMA. Не займається валідацією проти
 * реальних записів БД — це відповідальність виклику в scanReceipt.js.
 *
 * Моделі зі списку MODELS пробуються по черзі: як тільки поточна впирається
 * в ліміт запитів (429) чи стає недоступною (404/500/503/таймаут/обрив
 * з'єднання), запит повторюється на наступній моделі зі списку — і лише
 * якщо всі вони вичерпані або минув SCAN_DEADLINE_MS, користувач отримує
 * помилку.
 *
 * `locale` — код мови інтерфейсу викликача (див. #util/locale), впливає
 * лише на мову згенерованого тексту в промпті (name), нічого не
 * ламає, якщо не переданий (тоді buildPrompt сам впаде на англійську).
 * Помилки нижче кидаються з `.code` (стабільний машинний ідентифікатор) —
 * саме за ним фронтенд підбирає локалізований текст (див. frontend's
 * i18n/locales/*.ts, ключі receipts.scanErrors.*); `.message` лишається
 * англійською і призначений для логів/дебагу, а не для показу користувачу.
 */
export async function extractReceiptFromImage({ imageBase64, mimeType, categories, locale }) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    const error = new Error('GEMINI_API_KEY is not configured on the server')
    error.status = 500
    error.code = 'GEMINI_API_KEY_MISSING'
    throw error
  }

  const { aliased, idOf } = aliasCategories(categories)
  const body = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: buildPrompt(aliased, locale) },
          { inline_data: { mime_type: mimeType, data: imageBase64 } },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RECEIPT_SCHEMA,
      temperature: 0.2,
      // За замовчуванням flash-моделі "думають" (thinkingLevel: medium) —
      // для структурованого вилучення даних за жорсткою схемою це зайве і
      // помітно сповільнює відповідь. "low" різко скорочує latency, якість
      // розпізнавання чека (просте OCR + вибір категорії зі списку) не
      // потребує глибоких міркувань. "low" підтримують усі моделі з MODELS;
      // "minimal" — ні (Gemini 4 і 3.8 Flash відповідають на нього помилкою).
      thinkingConfig: { thinkingLevel: 'low' },
    },
  }

  const deadline = Date.now() + SCAN_DEADLINE_MS
  let response
  for (let i = 0; i < MODELS.length; i++) {
    const model = MODELS[i]
    const isLastModel = i === MODELS.length - 1
    const startedAt = Date.now()
    try {
      response = await callModel(model, body, apiKey, deadline)
      break
    } catch (cause) {
      const status = cause.response?.status
      const outOfTime = deadline - Date.now() < MIN_ATTEMPT_MS

      if (!isLastModel && !outOfTime) {
        console.warn(
          `[gemini] Модель "${model}" недоступна (${status || cause.code || cause.message}, ${Math.round((Date.now() - startedAt) / 1000)} с) — переходжу на "${MODELS[i + 1]}".`,
        )
        continue
      }

      if (!isLastModel) {
        const error = new Error(
          `Gemini did not answer within ${SCAN_DEADLINE_MS / 1000} s (last model "${model}": ${cause.response?.data?.error?.message || cause.message})`,
        )
        error.status = 502
        error.code = 'GEMINI_REQUEST_FAILED'
        error.cause = cause
        throw error
      }

      if (status === 429) {
        // На free tier це майже завжди вичерпана хвилинна/денна квота, а не
        // миттєвий глюк — Google сам каже почекати десятки секунд
        // (retryDelay). Усі моделі зі списку вичерпані, тож віддаємо .code +
        // retrySeconds (коли Google його повернув) — саме за retrySeconds
        // фронтенд підставляє реальний час очікування у локалізований текст
        // (receipts.scanErrors.rateLimitedIn), а не парсить .message.
        const retrySeconds = parseRetryDelaySeconds(cause)
        const error = new Error(
          retrySeconds
            ? `Gemini rate limit exceeded (all available models). Try again in about ${Math.ceil(retrySeconds)} seconds.`
            : 'Gemini rate limit exceeded (all available models). Try again later.',
        )
        error.status = 429
        error.code = 'GEMINI_RATE_LIMITED'
        if (retrySeconds) error.data = { retrySeconds: Math.ceil(retrySeconds) }
        error.cause = cause
        throw error
      }

      const error = new Error(
        `Failed to reach the Gemini API: ${cause.response?.data?.error?.message || cause.message}`,
      )
      error.status = 502
      error.code = 'GEMINI_REQUEST_FAILED'
      error.cause = cause
      throw error
    }
  }

  const text = response.data?.candidates?.[0]?.content?.parts?.[0]?.text
  if (!text) {
    const finishReason = response.data?.candidates?.[0]?.finishReason
    const error = new Error(
      `Gemini did not return a recognized result (${finishReason || 'empty response'})`,
    )
    error.status = 502
    error.code = 'GEMINI_EMPTY_RESPONSE'
    throw error
  }

  try {
    return unaliasCategories(JSON.parse(text), idOf)
  } catch (cause) {
    const error = new Error('Gemini returned invalid JSON')
    error.status = 502
    error.code = 'GEMINI_INVALID_JSON'
    error.cause = cause
    throw error
  }
}
