import { toCurrencyResolver } from './lookups.js'

/**
 * A template's second amount carries its currency the same way a
 * transaction's does (see lookups.js's toCurrencyResolver): every operation
 * it makes copies both, so a template saved before a category changed
 * currency goes on booking exactly the figures it was set up with.
 */
export default {
  async prepare({ items }) {
    return { toCurrency: await toCurrencyResolver('recurring_templates', items) }
  },

  beforeCreate({ body, ctx }) {
    return { ...body, toCurrency: ctx.toCurrency(body) }
  },
}
