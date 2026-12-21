import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import wrap from '../src/routers/wrap.js'

let server
let baseUrl
const slow = { started: Promise.withResolvers(), aborted: Promise.withResolvers() }
let fastSignal

before(async () => {
  const app = express()
  app.get('/slow', wrap(async (_req, { signal }) => {
    slow.started.resolve()
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    slow.aborted.resolve()
    return { never: 'sent' }
  }))
  app.get('/fast', wrap(async (_req, { signal }) => {
    fastSignal = signal
    return { some_value: 1 }
  }))
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

describe('wrap', () => {
  test('aborts the service’s signal when the client goes away before the answer', { timeout: 5_000 }, async () => {
    const client = new AbortController()
    const request = fetch(`${baseUrl}/slow`, { signal: client.signal })
    await slow.started.promise
    client.abort()
    await assert.rejects(request, { name: 'AbortError' })
    await slow.aborted.promise
  })

  test('leaves the signal alone once the answer is sent', async () => {
    const response = await fetch(`${baseUrl}/fast`)
    assert.deepEqual(await response.json(), { someValue: 1 })
    await new Promise(setImmediate)
    assert.equal(fastSignal.aborted, false)
  })
})
