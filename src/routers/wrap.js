import { camelizeKeys } from '#util/caseConvert'

/**
 * Wraps a `service(req, { signal })` handler into an Express route handler:
 * awaits it, camelizes the result (Postgres row shape -> the frontend's TS
 * model shape), and forwards thrown errors to the error middleware instead
 * of needing try/catch in every route.
 *
 * `signal` aborts when the client goes away before the answer (the app
 * cancelled the request, or the connection dropped), so a long service can
 * stop instead of finishing for no one — see receipt/scanReceipt.js, whose
 * Gemini calls would otherwise go on spending the free tier's quota. There
 * is no one to answer then, so nothing is sent.
 */
const wrap = (service) => async (req, res, next) => {
  const controller = new AbortController()
  // 'close' also comes after an answer was sent: only an unfinished one means the client left.
  res.on('close', () => {
    if (!res.writableFinished) controller.abort()
  })
  const { signal } = controller
  try {
    const result = await service(req, { signal })
    if (!signal.aborted) res.status(200).json(camelizeKeys(result))
  } catch (error) {
    if (!signal.aborted) next(error)
  }
}

export default wrap
