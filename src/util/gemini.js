import axios from 'axios'
import { languageNameFor } from '#util/locale'

const API_URL = 'https://generativelanguage.googleapis.com/v1beta/models'

// Моделі free tier, що читають фото і віддають JSON за схемою, у порядку
// переваги: щоразу пробуємо першу з них, що зараз доступна (див.
// generateWithFallback).
//
// Підібрано заміром (грудень 2026): кожну модель прогнано на справжньому
// чеку і п'яти синтетичних (UAH, RON зі знижками, PLN, 30 позицій, EUR з
// DCC). Ці чотири розпізнали все — позиції, суми зі знижками, TOTAL, дату,
// валюту — за 2–18 с. Відкинуті: gemini-4-hydrogen (жодної відповіді: 503
// через 10–228 с або таймаут), gemini-3.6/3.7/3.8-flash (так само точні,
// але 6–45 с і часті 503 "high demand"), gemma-4 (25–130 с, помилки в
// сумах), gemini-2.5-* і gemini-4-argon (404), pro/omni/neon/carbon (на
// free tier ліміт вичерпаний одразу).
const MODELS = [
  'gemini-3-flash-preview', // 5 RPM / 20 RPD; 3–11 с, найточніша з категоріями
  'gemini-4-helium', // 5–12 с
  'gemini-3.1-flash-lite', // 15 RPM / 500 RPD; 2–18 с
  'gemini-3.5-flash-lite', // 15 RPM / 500 RPD; 2–8 с
]

// Одна спроба — не довше за ATTEMPT_TIMEOUT_MS: моделі зі списку відповідають
// за 2–18 с навіть на чек із 30 позицій, тож довше — це перевантажена модель,
// і чекати на неї марно (503 "high demand" приходив і через 58, і через 228 с).
// Увесь скан — не довше за SCAN_DEADLINE_MS, хоч скільки спроб відмовило:
// інакше користувач чекає хвилинами, а проксі перед API обриває запит раніше,
// ніж бекенд відповість. На спробу, якій лишилось менше MIN_ATTEMPT_MS, не
// варто й починати.
const ATTEMPT_TIMEOUT_MS = 40_000
const SCAN_DEADLINE_MS = 90_000
const MIN_ATTEMPT_MS = 5_000

// Перевантажену модель (503 "high demand", 500, обірване з'єднання) пробуємо
// знову, а не викреслюємо: у години пік free tier відкидає більшість запитів
// за 1–2 с, але не всі — заміром (21.12.2026, вечір) helium і обидві lite
// відповіли лише на 1 запит із 4–8, проте й той прийшов за кілька секунд
// після відмови тієї ж моделі.
// Пауза перед новою спробою тієї ж моделі подвоюється з кожною її відмовою
// (1, 2, 4, 8, 8… с), а тим часом пробуються інші — так кожна модель
// отримує не більше ~10 запитів за хвилину, у межах її RPM.
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 8_000
const OVERLOAD_STATUSES = new Set([500, 502, 503, 504])

// Перевантажена модель часом не відмовляє, а мовчить до таймауту (40 с —
// чи не половина скану). Тож коли спроба не відповіла за HEDGE_AFTER_MS
// (успішні відповідають за 2–18 с, здебільшого до 10), паралельно з нею
// починається наступна, і береться та відповідь, що прийде першою. Більше
// MAX_IN_FLIGHT спроб одночасно — ні: на free tier кожна з'їдає ліміт.
const HEDGE_AFTER_MS = 10_000
const MAX_IN_FLIGHT = 2

/** A promise that resolves to null after `ms`, and a way to drop it early. */
function timer(ms) {
  let id
  const promise = new Promise((resolve) => {
    id = setTimeout(() => resolve(null), ms)
  })
  return { promise, cancel: () => clearTimeout(id) }
}

/** A promise that resolves to null once `signal` aborts, and a way to stop listening; null without a signal. */
function onAbort(signal) {
  if (!signal) return null
  let listener
  const promise = new Promise((resolve) => {
    listener = () => resolve(null)
    signal.addEventListener('abort', listener, { once: true })
  })
  return { promise, cancel: () => signal.removeEventListener('abort', listener) }
}

/**
 * The app closed the scan (see routers/wrap.js). Nobody gets this answer —
 * the connection is gone — so it only ends the scan.
 */
function scanCancelledError() {
  const error = new Error('Receipt scan cancelled: the app closed the request')
  error.status = 499
  error.code = 'RECEIPT_SCAN_CANCELLED'
  return error
}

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
 * Чи 429 — це вичерпаний денний ліміт (QuotaFailure з quotaId на кшталт
 * "GenerateRequestsPerDayPerProjectPerModel-FreeTier"): тоді retryDelay
 * нічого не означає, і до кінця скану цю модель пробувати марно.
 */
function isDailyQuota(cause) {
  const details = cause.response?.data?.error?.details
  const quota = details?.find((d) => d['@type']?.includes('QuotaFailure'))
  return quota?.violations?.some((v) => /PerDay/i.test(v.quotaId ?? '')) ?? false
}

const isTimeout = (cause) => cause.code === 'ECONNABORTED' || cause.code === 'ETIMEDOUT'

/**
 * Чи Google відмовив через сам ключ API: недійсний (400 з ErrorInfo.reason
 * "API_KEY_INVALID"), заблокований, без доступу до Gemini API (403
 * PERMISSION_DENIED), без автентифікації (401). Тоді жодна модель не
 * відповість, і виправити це може лише той, хто керує сервером.
 */
function isKeyRejected(cause) {
  const status = cause.response?.status
  if (status === 401 || status === 403) return true
  const details = cause.response?.data?.error?.details
  const info = details?.find((d) => d['@type']?.includes('ErrorInfo'))
  return /^API_KEY_/.test(info?.reason ?? '')
}

/**
 * Одна спроба: POST generateContent до моделі. Завжди виконується (не
 * кидає): `{ model, response }` або `{ model, cause }`.
 */
async function attempt(model, body, apiKey, timeout, signal) {
  try {
    const response = await axios.post(`${API_URL}/${model.name}:generateContent`, body, {
      params: { key: apiKey },
      timeout,
      signal,
    })
    return { model, response }
  } catch (cause) {
    return { model, cause }
  }
}

/**
 * Відповідь моделі, розібрана: `{ parsed }` — JSON за RECEIPT_SCHEMA (об'єкт
 * зі списком items), або `{ empty }` / `{ invalid }` — Error з причиною (для
 * логу й помилки скану). Текст збирається з усіх частин відповіді, крім
 * міркувань: модель може розбити його на кілька частин.
 */
export function readAnswer(response) {
  const candidate = response?.data?.candidates?.[0]
  const finishReason = candidate?.finishReason
  const text = (candidate?.content?.parts ?? [])
    .filter((part) => !part?.thought && typeof part?.text === 'string')
    .map((part) => part.text)
    .join('')
  if (!text.trim()) {
    // Без кандидатів — фото відхилене ще до генерації (promptFeedback.blockReason).
    return { empty: new Error(finishReason || response?.data?.promptFeedback?.blockReason || 'empty response') }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    return { invalid: new Error(`${cause.message}${finishReason && finishReason !== 'STOP' ? ` (${finishReason})` : ''}`) }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
    return { invalid: new Error('the answer has no "items" list') }
  }
  return { parsed }
}

/**
 * Генерація з повторами, поки якась модель не дасть придатну відповідь;
 * повертає її розібраний JSON (див. readAnswer). Щоразу береться перша за
 * MODELS модель, яку зараз можна пробувати; спроба, що мовчить
 * HEDGE_AFTER_MS, отримує паралельну (див. вище). Модель, що відмовила:
 * - перевантажена (OVERLOAD_STATUSES, ECONNRESET) — знову після паузи,
 *   що подвоюється (RETRY_BASE_MS … RETRY_MAX_MS);
 * - 429 — після retryDelay від Google, а з вичерпаним денним лімітом — ні;
 * - таймаут (ATTEMPT_TIMEOUT_MS) — ні: ще 40 с на ній — пів скану;
 * - ключ відхилено (isKeyRejected) — ні, і жодну іншу теж: ключ той самий;
 * - відповіла порожньо чи не за схемою — ні: інша модель прочитає чек
 *   по-своєму, а ця, найпевніше, повторила б те саме;
 * - решта (404 — знята, 400, немає зв'язку з Google) — ні.
 * Здається, коли минув SCAN_DEADLINE_MS або пробувати вже нічого, з
 * помилкою за причиною відмов (див. scanFailedError).
 *
 * `signal` — застосунок закрив скан (див. routers/wrap.js): спроби, що
 * тривають, скасовуються, нових не починається — інакше скан, на який уже
 * ніхто не чекає, і далі витрачав би ліміт free tier.
 */
async function generateWithFallback(body, apiKey, signal) {
  const deadline = Date.now() + SCAN_DEADLINE_MS
  const models = MODELS.map((name) => ({ name, nextAt: 0, overloads: 0, out: false, retryAt: null }))
  // Остання відмова кожного роду — за ними scanFailedError обирає причину.
  const seen = {
    overloaded: null,
    rateLimited: null,
    keyRejected: null,
    emptyAnswer: null,
    invalidAnswer: null,
    unreachable: null,
    notFound: null,
    other: null,
  }
  const running = new Map() // model -> { promise, controller, startedAt }
  let lastStartedAt = -Infinity
  const cancelled = onAbort(signal)

  try {
    for (;;) {
      if (signal?.aborted) {
        console.warn(`[gemini] Скан скасовано застосунком — спроб перервано: ${running.size}.`)
        throw scanCancelledError()
      }
      const now = Date.now()
      const idle = models.filter((m) => !m.out && !running.has(m))
      const ready = idle.find((m) => m.nextAt <= now)
      const mayStart =
        deadline - now >= MIN_ATTEMPT_MS && (running.size === 0 || (running.size < MAX_IN_FLIGHT && now - lastStartedAt >= HEDGE_AFTER_MS))
      if (ready && mayStart) {
        const controller = new AbortController()
        const timeout = Math.min(ATTEMPT_TIMEOUT_MS, deadline - now)
        running.set(ready, { promise: attempt(ready, body, apiKey, timeout, controller.signal), controller, startedAt: now })
        lastStartedAt = now
        continue
      }

      // Коли можна почати наступну спробу: щойно звільниться модель, але не
      // раніше, ніж поточна промовчить HEDGE_AFTER_MS.
      let startAt = Infinity
      if (idle.length && running.size < MAX_IN_FLIGHT) {
        startAt = Math.max(Math.min(...idle.map((m) => m.nextAt)), running.size ? lastStartedAt + HEDGE_AFTER_MS : 0, now)
        if (startAt > deadline - MIN_ATTEMPT_MS) startAt = Infinity
      }
      if (!running.size && startAt === Infinity) break

      const wake = startAt === Infinity ? null : timer(startAt - now)
      const result = await Promise.race([
        ...[...running.values()].map((r) => r.promise),
        ...(wake ? [wake.promise] : []),
        ...(cancelled ? [cancelled.promise] : []),
      ])
      wake?.cancel()
      if (!result) continue

      const { model, response, cause } = result
      const { startedAt } = running.get(model)
      running.delete(model)
      const seconds = Math.round((Date.now() - startedAt) / 1000)
      if (response) {
        const answer = readAnswer(response)
        if (answer.parsed) return answer.parsed
        model.out = true
        if (answer.empty) seen.emptyAnswer = answer.empty
        else seen.invalidAnswer = answer.invalid
        const what = answer.empty ? `порожня відповідь (${answer.empty.message})` : `пошкоджена відповідь (${answer.invalid.message})`
        console.warn(`[gemini] Модель "${model.name}": ${what} за ${seconds} с — пробуємо інші.`)
        continue
      }
      const outcome = recordFailure(model, cause, seen, models)
      const status = cause.response?.status
      console.warn(`[gemini] Модель "${model.name}": ${status || cause.code || cause.message} за ${seconds} с — ${outcome}.`)
    }
  } finally {
    // Відповідь уже є (чи скан здався або скасований): решта спроб нікому не потрібна.
    for (const { controller } of running.values()) controller.abort()
    cancelled?.cancel()
  }

  throw scanFailedError(seen, models)
}

/** Коли (і чи) пробувати модель знову після її відмови; повертає опис для логу. */
function recordFailure(model, cause, seen, models) {
  const status = cause.response?.status
  if (status === 429) {
    seen.rateLimited = cause
    const retrySeconds = parseRetryDelaySeconds(cause)
    if (isDailyQuota(cause) || retrySeconds == null) {
      model.out = true
      return isDailyQuota(cause) ? 'денний ліміт вичерпано' : 'ліміт вичерпано'
    }
    model.retryAt = Date.now() + retrySeconds * 1000
    model.nextAt = model.retryAt
    return `ліміт, повтор через ${Math.ceil(retrySeconds)} с`
  }
  if (isTimeout(cause)) {
    seen.overloaded = cause
    model.out = true
    return 'не відповіла вчасно'
  }
  if (OVERLOAD_STATUSES.has(status) || cause.code === 'ECONNRESET') {
    seen.overloaded = cause
    const pause = Math.min(RETRY_BASE_MS * 2 ** model.overloads, RETRY_MAX_MS)
    model.overloads++
    model.nextAt = Date.now() + pause * (0.8 + Math.random() * 0.4)
    return `перевантажена, повтор через ~${Math.round(pause / 1000)} с`
  }
  model.out = true
  if (isKeyRejected(cause)) {
    seen.keyRejected = cause
    for (const m of models) m.out = true
    return 'ключ API відхилено — інші моделі не пробуємо'
  }
  if (!cause.response && cause.code) {
    seen.unreachable = cause
    return 'немає зв’язку з Google'
  }
  if (status === 404) {
    seen.notFound = cause
    return 'модель знята'
  }
  seen.other = cause
  return 'відмовила'
}

/**
 * Помилка скану, на який жодна модель не дала придатної відповіді, з `.code` за причиною
 * (за ним фронтенд підбирає текст для користувача), від найпевнішої:
 * - GEMINI_KEY_INVALID — Google відхилив ключ API (isKeyRejected): з ним не
 *   відповість жодна модель, хоч би що ще трапилось;
 * - GEMINI_OVERLOADED — котрась із моделей була перевантажена (503,
 *   таймаут): за кілька хвилин, найпевніше, вдасться;
 * - GEMINI_RATE_LIMITED — усі моделі уперлися в ліміт запитів (429), з
 *   retrySeconds — коли звільниться найближча, якщо Google це сказав;
 * - GEMINI_EMPTY_RESPONSE / GEMINI_INVALID_JSON — моделі, що відповіли,
 *   відповіли порожньо (напр. відхилили фото) чи не за схемою: це про цей
 *   скан більше, ніж відмови тих, що не відповіли зовсім;
 * - GEMINI_UNREACHABLE — сервер не дістався до Google (DNS, мережа);
 * - GEMINI_MODELS_UNAVAILABLE — моделі зі списку MODELS зняті (404): сервер
 *   треба оновити;
 * - GEMINI_REQUEST_FAILED — усе інше (напр. 400 з іншої причини).
 * Ключ, зв'язок і зняті моделі — справа того, хто керує сервером, а не
 * користувача: перевантаження чи ліміт минають самі.
 */
function scanFailedError(seen, models) {
  const describe = (cause) => cause.response?.data?.error?.message || cause.message
  const failed = (message, code, cause) => Object.assign(new Error(`${message}: ${describe(cause)}`), { status: 502, code, cause })
  let error
  if (seen.keyRejected) {
    error = failed('Google rejected the Gemini API key', 'GEMINI_KEY_INVALID', seen.keyRejected)
  } else if (seen.overloaded) {
    error = new Error(`Gemini is overloaded: no model answered (last: ${describe(seen.overloaded)})`)
    error.status = 503
    error.code = 'GEMINI_OVERLOADED'
    error.cause = seen.overloaded
  } else if (seen.rateLimited) {
    const now = Date.now()
    const waits = models.filter((m) => !m.out && m.retryAt != null).map((m) => Math.ceil((m.retryAt - now) / 1000))
    const retrySeconds = waits.length ? Math.max(1, Math.min(...waits)) : null
    error = new Error(
      retrySeconds
        ? `Gemini rate limit exceeded (all available models). Try again in about ${retrySeconds} seconds.`
        : 'Gemini rate limit exceeded (all available models). Try again later.',
    )
    error.status = 429
    error.code = 'GEMINI_RATE_LIMITED'
    if (retrySeconds) error.data = { retrySeconds }
    error.cause = seen.rateLimited
  } else if (seen.emptyAnswer) {
    error = failed('Gemini did not return a recognized result', 'GEMINI_EMPTY_RESPONSE', seen.emptyAnswer)
  } else if (seen.invalidAnswer) {
    error = failed('Gemini returned invalid JSON', 'GEMINI_INVALID_JSON', seen.invalidAnswer)
  } else if (seen.unreachable) {
    error = failed('Could not connect to the Gemini API', 'GEMINI_UNREACHABLE', seen.unreachable)
  } else if (seen.notFound) {
    error = failed('The Gemini models this server uses are gone (404)', 'GEMINI_MODELS_UNAVAILABLE', seen.notFound)
  } else {
    error = new Error(`Failed to reach the Gemini API: ${seen.other ? describe(seen.other) : 'no model to try'}`)
    error.status = 502
    error.code = 'GEMINI_REQUEST_FAILED'
    error.cause = seen.other
  }
  return error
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
function buildPrompt(categories, locale, partCount) {
  const languageName = languageNameFor(locale)
  // Довгий чек фронтенд надсилає частинами (див. scanReceipt.js's
  // normalizeImages): цілим він зменшився б до нечитабельного.
  const parts =
    partCount > 1
      ? `\n\nThe receipt is long, so it comes as ${partCount} images: consecutive parts of ONE receipt, top to bottom, cut between lines. Read them together as one receipt: list each item once, and remember that the discount lines under an item may continue at the top of the next part.`
      : ''
  return `You are reading a photo of a retail/purchase receipt for a family finance-tracking app.${parts}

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
 * Викликає Gemini (multimodal) з фото чека (`images` — `{ base64, mimeType }`:
 * одне, або частини довгого чека згори донизу) + списком категорій, повертає
 * розпарсений JSON-об'єкт за RECEIPT_SCHEMA. Не займається валідацією проти
 * реальних записів БД — це відповідальність виклику в scanReceipt.js.
 *
 * Моделі зі списку MODELS пробуються по черзі, а перевантажені — знову й
 * знову, доки котрась не дасть придатну відповідь — порожня чи не за схемою
 * означає перейти до іншої моделі (див. generateWithFallback): користувач
 * отримує помилку, лише коли пробувати вже нічого або минув
 * SCAN_DEADLINE_MS. `signal` скасовує скан, коли застосунок його закрив:
 * тоді кидається RECEIPT_SCAN_CANCELLED, і Gemini більше не питають.
 *
 * `locale` — код мови інтерфейсу викликача (див. #util/locale), впливає
 * лише на мову згенерованого тексту в промпті (name), нічого не
 * ламає, якщо не переданий (тоді buildPrompt сам впаде на англійську).
 * Помилки кидаються з `.code` (стабільний машинний ідентифікатор, див. scanFailedError) —
 * саме за ним фронтенд підбирає локалізований текст (див. frontend's
 * i18n/locales/*.ts, ключі receipts.scanErrors.*); `.message` лишається
 * англійською і призначений для логів/дебагу, а не для показу користувачу.
 */
export async function extractReceiptFromImage({ images, categories, locale, signal }) {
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
          { text: buildPrompt(aliased, locale, images.length) },
          ...images.map(({ base64, mimeType }) => ({ inline_data: { mime_type: mimeType, data: base64 } })),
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

  const parsed = await generateWithFallback(body, apiKey, signal)
  return unaliasCategories(parsed, idOf)
}
