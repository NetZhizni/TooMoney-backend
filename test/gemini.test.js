import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import { aliasCategories, extractReceiptFromImage, unaliasCategories } from '#util/gemini'

const groceries = { id: '019b2c4e-7a00-7c3d-9e2f-5a1b2c3d4e00', kind: 'expense', parentId: null, name: 'Продукти' }
const dairy = { id: '019b2c4e-7a01-7c3d-9e2f-5a1b2c3d4e01', kind: 'expense', parentId: groceries.id, name: 'Молочне' }
const orphan = { id: '019b2c4e-7a02-7c3d-9e2f-5a1b2c3d4e02', kind: 'expense', parentId: 'archived-parent', name: 'Сироп' }
const categories = [groceries, dairy, orphan]

describe('aliasCategories', () => {
  test('gives each category a short id and keeps the hierarchy', () => {
    const { aliased, idOf } = aliasCategories(categories)
    assert.deepEqual(aliased.map((c) => [c.id, c.parentId]), [['c1', null], ['c2', 'c1'], ['c3', 'archived-parent']])
    assert.equal(idOf.get('c2'), dairy.id)
  })

  test('turns the short ids in an answer back into real ones', () => {
    const { idOf } = aliasCategories(categories)
    const answer = {
      total: 10,
      items: [
        { name: 'Молоко', categoryId: 'c1', subcategoryId: 'c2', suggestedCategory: null },
        { name: 'Сир', categoryId: ' c1 ', subcategoryId: null, suggestedCategory: { name: 'Сири', parentId: 'c1' } },
        { name: 'Щось', categoryId: 'c99', subcategoryId: null, suggestedCategory: null },
        null,
      ],
    }
    const { items, total } = unaliasCategories(answer, idOf)
    assert.equal(total, 10)
    assert.deepEqual([items[0].categoryId, items[0].subcategoryId], [groceries.id, dairy.id])
    assert.equal(items[1].categoryId, groceries.id)
    assert.equal(items[1].suggestedCategory.parentId, groceries.id)
    assert.equal(items[2].categoryId, 'c99', 'an unknown id is left for scanReceipt.js to drop')
    assert.equal(items[3], null)
  })
})

describe('extractReceiptFromImage', () => {
  const ok = (items) => ({ data: { candidates: [{ content: { parts: [{ text: JSON.stringify({ items }) }] } }] } })
  const fail = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { error: { status: 'X', message: `HTTP ${status}`, ...extra } } } })
  const timedOut = () => Object.assign(new Error('timeout of 40000ms exceeded'), { code: 'ECONNABORTED' })
  const modelOf = (call) => call.arguments[0].match(/models\/(.+):generateContent/)[1]
  const scan = () => extractReceiptFromImage({ imageBase64: 'AAAA', mimeType: 'image/jpeg', categories, locale: 'uk' })

  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'test-key'
    mock.method(console, 'warn', () => {})
  })
  afterEach(() => mock.restoreAll())

  test('sends short category ids and returns real ones', async () => {
    const post = mock.method(axios, 'post', async () => ok([{ name: 'Молоко', amount: 1, categoryId: 'c1', subcategoryId: 'c2' }]))
    const result = await scan()
    const prompt = post.mock.calls[0].arguments[1].contents[0].parts[0].text
    assert.match(prompt, /- c1 \| Продукти\n {2}- c2 \| Молочне/)
    assert.doesNotMatch(prompt, new RegExp(groceries.id))
    assert.deepEqual([result.items[0].categoryId, result.items[0].subcategoryId], [groceries.id, dairy.id])
  })

  test('moves on from an overloaded model (503) without retrying it', async () => {
    let n = 0
    const post = mock.method(axios, 'post', async () => {
      if (n++ === 0) throw fail(503)
      return ok([])
    })
    await scan()
    const models = post.mock.calls.map(modelOf)
    assert.equal(models.length, 2)
    assert.notEqual(models[0], models[1])
  })

  test('retries an internal error (500) once on the same model', async () => {
    let n = 0
    const post = mock.method(axios, 'post', async () => {
      if (n++ === 0) throw fail(500)
      return ok([])
    })
    await scan()
    const models = post.mock.calls.map(modelOf)
    assert.deepEqual(models, [models[0], models[0]])
  })

  test('caps each attempt, and gives up when the scan runs out of time', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 })
    const post = mock.method(axios, 'post', async (_url, _body, { timeout }) => {
      mock.timers.tick(timeout)
      throw timedOut()
    })
    await assert.rejects(scan(), { code: 'GEMINI_REQUEST_FAILED', message: /did not answer within 90 s/ })
    const timeouts = post.mock.calls.map((call) => call.arguments[2].timeout)
    assert.deepEqual(timeouts, [40_000, 40_000, 10_000], 'the third attempt only gets what is left of the 90 s')
  })

  test('reports the rate limit when every model is out of quota', async () => {
    const quota = { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31.2s' }] }
    const post = mock.method(axios, 'post', async () => {
      throw fail(429, quota)
    })
    await assert.rejects(scan(), (error) => error.code === 'GEMINI_RATE_LIMITED' && error.data.retrySeconds === 32)
    assert.equal(new Set(post.mock.calls.map(modelOf)).size, post.mock.calls.length, 'each model tried once')
  })
})
