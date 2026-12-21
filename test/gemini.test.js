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
  const scan = (images = [{ base64: 'AAAA', mimeType: 'image/jpeg' }], signal) => extractReceiptFromImage({ images, categories, locale: 'uk', signal })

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

  test('sends the parts of a long receipt as images in order, and says they are one receipt', async () => {
    const post = mock.method(axios, 'post', async () => ok([]))
    await scan([{ base64: 'AAAA', mimeType: 'image/jpeg' }, { base64: 'BBBB', mimeType: 'image/png' }])
    const parts = post.mock.calls[0].arguments[1].contents[0].parts
    assert.deepEqual(parts.slice(1).map((p) => [p.inline_data.mime_type, p.inline_data.data]), [['image/jpeg', 'AAAA'], ['image/png', 'BBBB']])
    assert.match(parts[0].text, /comes as 2 images: consecutive parts of ONE receipt/)
  })

  test('says nothing about parts for a single photo', async () => {
    const post = mock.method(axios, 'post', async () => ok([]))
    await scan()
    const parts = post.mock.calls[0].arguments[1].contents[0].parts
    assert.equal(parts.length, 2)
    assert.doesNotMatch(parts[0].text, /consecutive parts/)
  })

  describe('an answer that can’t be used', () => {
    const answer = (data) => ({ data })
    const text = (...parts) => answer({ candidates: [{ content: { parts: parts.map((p) => (typeof p === 'string' ? { text: p } : p)) }, finishReason: 'STOP' }] })
    const cases = {
      'is empty': answer({ candidates: [{ finishReason: 'SAFETY' }] }),
      'was blocked before it began': answer({ promptFeedback: { blockReason: 'IMAGE_SAFETY' } }),
      'is not JSON': text('{"items": [{"name": "Моло'),
      'has no items list': text('{"merchant": "Сільпо"}'),
    }
    for (const [what, bad] of Object.entries(cases)) {
      test(`${what}: the next model is asked, and this one isn’t asked again`, async () => {
        let n = 0
        const post = mock.method(axios, 'post', async () => (n++ === 0 ? bad : ok([{ name: 'Молоко', amount: 1, categoryId: 'c1', subcategoryId: null }])))
        const result = await scan()
        assert.equal(result.items[0].categoryId, groceries.id)
        const models = post.mock.calls.map(modelOf)
        assert.equal(models.length, 2)
        assert.notEqual(models[0], models[1])
      })
    }

    test('from every model: the scan fails as empty, saying why', async () => {
      const post = mock.method(axios, 'post', async () => cases['was blocked before it began'])
      await assert.rejects(scan(), (error) => error.code === 'GEMINI_EMPTY_RESPONSE' && /IMAGE_SAFETY/.test(error.message))
      assert.equal(new Set(post.mock.calls.map(modelOf)).size, post.mock.callCount(), 'each model once')
    })

    test('from every model: the scan fails as invalid JSON', async () => {
      mock.method(axios, 'post', async () => cases['is not JSON'])
      await assert.rejects(scan(), { code: 'GEMINI_INVALID_JSON' })
    })

    test('reads an answer split into parts, leaving out the model’s thoughts', async () => {
      mock.method(axios, 'post', async () => text({ text: 'Let me read the receipt…', thought: true }, '{"items": [{"name": "Хліб", ', '"amount": 2}]}'))
      const result = await scan()
      assert.deepEqual(result.items.map((i) => i.name), ['Хліб'])
    })
  })

  test('moves on to the next model at once after a 503', async () => {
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

  describe('on a fake clock', () => {
    const quota = (retryDelay, quotaId) => ({
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
      ],
    })
    const perMinute = quota('31.2s', 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier')
    const perDay = quota('31.2s', 'GenerateRequestsPerDayPerProjectPerModel-FreeTier')

    beforeEach(() => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
      mock.method(Math, 'random', () => 0.5) // no jitter: a pause is exactly 1, 2, 4… s
    })
    afterEach(() => mock.timers.reset())

    // Moves the clock on until the scan settles: the retry pauses are real
    // setTimeouts, which only a tick lets fire.
    async function settle(promise) {
      let settled = false
      promise.then(() => (settled = true), () => (settled = true))
      while (!settled) {
        await new Promise(setImmediate)
        mock.timers.tick(250)
      }
      return promise
    }

    test('comes back to an overloaded model after a pause, and to the others in turn', async () => {
      let n = 0
      const post = mock.method(axios, 'post', async () => {
        if (n++ < 5) throw fail(503)
        return ok([])
      })
      await settle(scan())
      const models = post.mock.calls.map(modelOf)
      assert.equal(new Set(models.slice(0, 4)).size, 4, 'every model once first')
      assert.deepEqual(models.slice(4), [models[0], models[1]], 'then again, in the same order')
    })

    test('gives up as overloaded when no model answers in time, within each model’s rate limit', async () => {
      const at = []
      const post = mock.method(axios, 'post', async () => {
        at.push(Date.now())
        throw fail(503)
      })
      await assert.rejects(settle(scan()), (error) => error.code === 'GEMINI_OVERLOADED' && error.status === 503)
      const models = post.mock.calls.map(modelOf)
      for (const model of new Set(models)) {
        const calls = models.filter((m) => m === model).length
        assert.ok(calls >= 5 && calls <= 15, `${model}: ${calls} calls`)
      }
      assert.ok(Math.max(...at) <= 85_000, 'no attempt starts with less than 5 s left')
    })

    test('starts another model next to one that is slow to answer, and takes the first answer', async () => {
      const calls = []
      mock.method(axios, 'post', (_url, _body, { signal }) => {
        calls.push({ at: Date.now(), signal })
        if (calls.length === 1) return new Promise(() => {}) // never answers
        return new Promise((resolve) => setTimeout(() => resolve(ok([{ name: 'Молоко', amount: 1, categoryId: null, subcategoryId: null }])), 2_000))
      })
      const result = await settle(scan())
      assert.equal(result.items.length, 1)
      assert.deepEqual(calls.map((c) => c.at), [0, 10_000])
      assert.equal(calls[0].signal.aborted, true, 'the slow attempt is cancelled once the other answers')
    })

    test('drops a model that timed out, and gives up when the scan runs out of time', async () => {
      const post = mock.method(axios, 'post', (_url, _body, { timeout }) => {
        const startedAt = Date.now()
        return new Promise((_resolve, reject) => setTimeout(() => reject(timedOut()), timeout)).finally(() => assert.ok(Date.now() - startedAt <= 40_000))
      })
      await assert.rejects(settle(scan()), { code: 'GEMINI_OVERLOADED' })
      const models = post.mock.calls.map(modelOf)
      assert.equal(new Set(models).size, 4, 'each model once')
      assert.ok(post.mock.calls.every((call) => call.arguments[2].timeout <= 40_000))
    })

    test('waits out a per-minute rate limit, and reports it when it outlasts the scan', async () => {
      const post = mock.method(axios, 'post', async () => {
        throw fail(429, perMinute)
      })
      await assert.rejects(settle(scan()), (error) => error.code === 'GEMINI_RATE_LIMITED' && error.data.retrySeconds === 32)
      const models = post.mock.calls.map(modelOf)
      assert.equal(models.length, 12, 'each model at 0, 31.2 and 62.4 s')
    })

    test('drops a model whose daily quota is spent', async () => {
      const post = mock.method(axios, 'post', async () => {
        throw fail(429, perDay)
      })
      await assert.rejects(settle(scan()), (error) => error.code === 'GEMINI_RATE_LIMITED' && error.data === undefined)
      const models = post.mock.calls.map(modelOf)
      assert.equal(new Set(models).size, models.length, 'each model tried once')
    })

    test('stops asking Gemini once the app closes the scan', async () => {
      const signals = []
      mock.method(axios, 'post', (_url, _body, { signal }) => {
        signals.push(signal)
        return new Promise(() => {}) // never answers: hedged after 10 s, timed out after 40 s
      })
      const app = new AbortController()
      const scanning = scan(undefined, app.signal)
      await new Promise(setImmediate)
      mock.timers.tick(10_000) // a second attempt starts next to the silent first one
      await new Promise(setImmediate)
      assert.equal(signals.length, 2)

      app.abort()
      await assert.rejects(scanning, { code: 'RECEIPT_SCAN_CANCELLED' })
      assert.ok(signals.every((s) => s.aborted), 'the attempts in flight are cancelled')
      for (let i = 0; i < 40; i++) {
        mock.timers.tick(2_500)
        await new Promise(setImmediate)
      }
      assert.equal(signals.length, 2, 'and no new one starts')
    })

    test('asks nothing when the scan was closed before it began', async () => {
      const post = mock.method(axios, 'post', async () => ok([]))
      await assert.rejects(scan(undefined, AbortSignal.abort()), { code: 'RECEIPT_SCAN_CANCELLED' })
      assert.equal(post.mock.callCount(), 0)
    })

    test('drops a model the API does not have (404), and says the server needs an update when none is left', async () => {
      const post = mock.method(axios, 'post', async () => {
        throw fail(404)
      })
      await assert.rejects(settle(scan()), { code: 'GEMINI_MODELS_UNAVAILABLE' })
      const models = post.mock.calls.map(modelOf)
      assert.equal(new Set(models).size, models.length, 'each model tried once')
    })

    test('stops at the first model when Google rejects the API key', async () => {
      // What Google answers for a key that isn't valid (checked against the real API).
      const invalidKey = { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] }
      const post = mock.method(axios, 'post', async () => {
        throw fail(400, invalidKey)
      })
      await assert.rejects(settle(scan()), { code: 'GEMINI_KEY_INVALID' })
      assert.equal(post.mock.callCount(), 1, 'the other models have the same key')
    })

    test('takes a refused key (403) for the key’s fault too, even next to an overloaded model', async () => {
      let n = 0
      mock.method(axios, 'post', async () => {
        throw n++ === 0 ? fail(503) : fail(403)
      })
      await assert.rejects(settle(scan()), { code: 'GEMINI_KEY_INVALID' })
    })

    test('says the server can’t reach Google when no request gets through', async () => {
      const post = mock.method(axios, 'post', async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND generativelanguage.googleapis.com'), { code: 'ENOTFOUND' })
      })
      await assert.rejects(settle(scan()), { code: 'GEMINI_UNREACHABLE' })
      assert.equal(new Set(post.mock.calls.map(modelOf)).size, post.mock.callCount(), 'each model tried once')
    })

    test('keeps the general failure for any other refusal', async () => {
      mock.method(axios, 'post', async () => {
        throw fail(400)
      })
      await assert.rejects(settle(scan()), { code: 'GEMINI_REQUEST_FAILED' })
    })
  })
})
