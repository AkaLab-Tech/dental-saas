/**
 * i18n key-parity check for task #713 (an appointment cost cleared silently),
 * moved by #726 to `common.moneyInvalid`: the field-level error shown when a
 * money input holds text parseMoneyInput refuses. It must exist as a non-empty
 * string in es, en and ar, and the es text keeps the prefix the #713 e2e
 * asserts on. Each locale is asserted separately so one missing locale fails
 * on its own.
 */
import { describe, it, expect } from 'vitest'
import es from './locales/es.json'
import en from './locales/en.json'
import ar from './locales/ar.json'

const locales = { es, en, ar } as const
const commonOf = (dict: unknown) => (dict as { common: Record<string, unknown> }).common

const KEY = 'moneyInvalid'

describe(`task #713 / #726 i18n key parity - common.${KEY}`, () => {
  it.each(Object.entries(locales))('%s: exists as a non-empty string', (code, dict) => {
    const value = commonOf(dict)[KEY]
    expect(value, `${code}.json common.${KEY} is missing`).toBeTypeOf('string')
    expect((value as string).trim().length, `${code}.json ${KEY} is empty`).toBeGreaterThan(0)
  })

  it('es keeps the prefix the #713 e2e asserts on', () => {
    expect(commonOf(es)[KEY]).toMatch(/^El monto no es un número válido/)
  })

  it('the retired appointments.form.costInvalid key is gone from every locale', () => {
    for (const [code, dict] of Object.entries(locales)) {
      const form = (dict as { appointments: { form: Record<string, unknown> } }).appointments.form
      expect(form.costInvalid, `${code}.json still has costInvalid`).toBeUndefined()
    }
  })
})
