import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { capOperations, groupItems, normalizeCurrency, normalizeImages, normalizeItem } from '#services/receipt/scanReceipt'

const groceries = { id: '11111111-1111-7111-8111-111111111111', kind: 'expense', parentId: null, name: 'Продукти' }
const home = { id: '22222222-2222-7222-8222-222222222222', kind: 'expense', parentId: null, name: 'Дім' }
const dairy = { id: '33333333-3333-7333-8333-333333333333', kind: 'expense', parentId: groceries.id, name: 'Молочне' }
const salary = { id: '44444444-4444-7444-8444-444444444444', kind: 'income', parentId: null, name: 'Зарплата' }
const categoryById = new Map([groceries, home, dairy, salary].map((c) => [c.id, c]))

const item = (overrides) => ({ name: 'X', amount: 1, type: 'expense', categoryId: null, subcategoryId: null, suggestedCategory: null, ...overrides })

describe('normalizeImages', () => {
  test('reads one photo, from bare base64 or a data URL', () => {
    assert.deepEqual(normalizeImages({ image: 'AAAA', mimeType: 'image/png' }), [{ base64: 'AAAA', mimeType: 'image/png' }])
    assert.deepEqual(normalizeImages({ image: 'data:image/webp;base64,BBBB' }), [{ base64: 'BBBB', mimeType: 'image/webp' }])
  })

  test('reads the parts of a long receipt in order, and ignores the whole picture sent with them', () => {
    const body = { image: 'WHOLE', mimeType: 'image/jpeg', parts: [{ image: 'TOP', mimeType: 'image/jpeg' }, { image: 'END', mimeType: 'image/jpeg' }] }
    assert.deepEqual(normalizeImages(body).map((i) => i.base64), ['TOP', 'END'])
  })

  test('refuses a part that is missing or in a format Gemini does not read', () => {
    assert.throws(() => normalizeImages({ parts: [{ image: 'TOP' }, {}] }), { code: 'RECEIPT_IMAGE_REQUIRED' })
    assert.throws(() => normalizeImages({ parts: [{ image: 'TOP', mimeType: 'image/gif' }] }), { code: 'RECEIPT_UNSUPPORTED_FORMAT' })
  })

  test('refuses too many parts, or parts too big together', () => {
    assert.throws(() => normalizeImages({ parts: Array.from({ length: 11 }, () => ({ image: 'A' })) }), { code: 'RECEIPT_IMAGE_TOO_LARGE' })
    const big = 'A'.repeat(7_000_000)
    assert.throws(() => normalizeImages({ parts: [{ image: big }, { image: big }, { image: big }, { image: big }] }), { code: 'RECEIPT_IMAGE_TOO_LARGE' })
  })
})

describe('normalizeCurrency', () => {
  test('keeps an ISO code, upper-cased', () => {
    assert.equal(normalizeCurrency('RON'), 'RON')
    assert.equal(normalizeCurrency('uah'), 'UAH')
  })
  test('maps what receipts print instead of a code', () => {
    assert.equal(normalizeCurrency('Lei'), 'RON')
    assert.equal(normalizeCurrency(' грн '), 'UAH')
    assert.equal(normalizeCurrency('zł'), 'PLN')
  })
  test('gives up on anything else', () => {
    assert.equal(normalizeCurrency('money'), null)
    assert.equal(normalizeCurrency(null), null)
  })
})

describe('normalizeItem', () => {
  test('keeps a suggested category only for an item without one, with a valid parent', () => {
    const suggested = normalizeItem(item({ suggestedCategory: { name: ' Посуд ', parentId: home.id } }), categoryById)
    assert.deepEqual(suggested.suggestedCategory, { name: 'Посуд', parentId: home.id })

    const categorized = normalizeItem(item({ categoryId: groceries.id, suggestedCategory: { name: 'Посуд', parentId: null } }), categoryById)
    assert.equal(categorized.suggestedCategory, null)
  })

  test('drops a parent that is unknown, a subcategory, or of the other kind', () => {
    for (const parentId of ['55555555-5555-7555-8555-555555555555', dairy.id, salary.id]) {
      const normalized = normalizeItem(item({ suggestedCategory: { name: 'Посуд', parentId } }), categoryById)
      assert.deepEqual(normalized.suggestedCategory, { name: 'Посуд', parentId: null })
    }
  })

  test('keeps a subcategory proposed under the category an item landed in without one', () => {
    const meat = { name: "М'ясо", parentId: groceries.id }
    assert.deepEqual(normalizeItem(item({ categoryId: groceries.id, suggestedCategory: meat }), categoryById).suggestedCategory, meat)
    // Under another category, or for an item that already has a subcategory: dropped.
    assert.equal(normalizeItem(item({ categoryId: home.id, suggestedCategory: meat }), categoryById).suggestedCategory, null)
    assert.equal(normalizeItem(item({ categoryId: groceries.id, subcategoryId: dairy.id, suggestedCategory: meat }), categoryById).suggestedCategory, null)
  })

  test('a suggestion that already exists is used instead of offered', () => {
    const sub = normalizeItem(item({ categoryId: groceries.id, suggestedCategory: { name: 'молочне', parentId: groceries.id } }), categoryById)
    assert.deepEqual([sub.categoryId, sub.subcategoryId, sub.suggestedCategory], [groceries.id, dairy.id, null])

    const top = normalizeItem(item({ suggestedCategory: { name: 'Дім', parentId: null } }), categoryById)
    assert.deepEqual([top.categoryId, top.subcategoryId, top.suggestedCategory], [home.id, null, null])
  })

  test('a suggestion without a name is no suggestion', () => {
    assert.equal(normalizeItem(item({ suggestedCategory: { name: '  ', parentId: home.id } }), categoryById).suggestedCategory, null)
  })
})

describe('grouping', () => {
  test('uncategorized items are grouped by their suggested category, not lumped together', () => {
    const groups = groupItems([
      item({ name: 'Каструля', amount: 0.22, suggestedCategory: { name: 'Посуд', parentId: home.id } }),
      item({ name: 'Тарілка', amount: 3, suggestedCategory: { name: 'посуд', parentId: home.id } }),
      item({ name: 'Корм', amount: 5, suggestedCategory: { name: 'Тварини', parentId: null } }),
      item({ name: 'Сир', amount: 6.7, categoryId: groceries.id, subcategoryId: dairy.id }),
    ])
    assert.equal(groups.length, 3)
    const operations = capOperations(groups)
    assert.deepEqual(operations[0], {
      type: 'expense',
      amount: 3.22,
      categoryId: null,
      subcategoryId: null,
      suggestedCategory: { name: 'Посуд', parentId: home.id },
      note: 'Каструля, Тарілка',
    })
  })

  test('groups past the limit are merged into one uncategorized operation, never dropped', () => {
    const items = Array.from({ length: 13 }, (_, i) => item({ name: `N${i}`, amount: 1, suggestedCategory: { name: `C${i}`, parentId: null } }))
    const operations = capOperations(groupItems(items), 10)
    assert.equal(operations.length, 10)
    const total = operations.reduce((sum, op) => sum + op.amount, 0)
    assert.equal(total, 13)
    const merged = operations.at(-1)
    assert.equal(merged.categoryId, null)
    assert.equal(merged.suggestedCategory, null)
    assert.equal(merged.note, 'N9, N10, N11, N12')
  })

  test('lines of one category are split by the proposed subcategory', () => {
    const groups = groupItems([
      item({ name: 'Шинка', amount: 25.26, categoryId: groceries.id, suggestedCategory: { name: "М'ясо", parentId: groceries.id } }),
      item({ name: 'Ковбаса', amount: 10.81, categoryId: groceries.id, suggestedCategory: { name: "м'ясо", parentId: groceries.id } }),
      item({ name: 'Редиска', amount: 1.96, categoryId: groceries.id, suggestedCategory: { name: 'Овочі', parentId: groceries.id } }),
    ])
    assert.deepEqual(
      groups.map((g) => [g.suggestedCategory.name, g.names.join(', ')]),
      [["М'ясо", 'Шинка, Ковбаса'], ['Овочі', 'Редиска']],
    )
  })

  test('past the limit, proposed subcategories go before anything loses its category', () => {
    const items = [
      ...Array.from({ length: 9 }, (_, i) => item({ name: `G${i}`, categoryId: groceries.id, suggestedCategory: { name: `S${i}`, parentId: groceries.id } })),
      item({ name: 'Каструля', amount: 2, categoryId: home.id }),
      item({ name: 'Корм', amount: 3, suggestedCategory: { name: 'Тварини', parentId: null } }),
    ]
    const operations = capOperations(groupItems(items), 10)
    assert.deepEqual(
      operations.map((op) => [op.categoryId, op.suggestedCategory?.name ?? null, op.amount]),
      [
        [groceries.id, null, 9],
        [home.id, null, 2],
        [null, 'Тварини', 3],
      ],
    )
    assert.equal(operations[0].note, 'G0, G1, G2, G3, G4, G5, G6, G7, G8')
  })

  test('a refund past the limit gets its own merged operation', () => {
    const items = [
      ...Array.from({ length: 10 }, (_, i) => item({ name: `N${i}`, suggestedCategory: { name: `C${i}`, parentId: null } })),
      item({ name: 'Повернення', amount: 2, type: 'income' }),
    ]
    const operations = capOperations(groupItems(items), 10)
    assert.equal(operations.length, 10)
    assert.deepEqual(
      operations.filter((op) => op.type === 'income').map((op) => op.amount),
      [2],
    )
    assert.equal(operations.reduce((sum, op) => sum + (op.type === 'income' ? -op.amount : op.amount), 0), 8)
  })
})
