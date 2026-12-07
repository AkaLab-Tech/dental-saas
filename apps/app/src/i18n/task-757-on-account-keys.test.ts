import { describe, it, expect } from 'vitest'
import esLocale from './locales/es.json'
import enLocale from './locales/en.json'
import arLocale from './locales/ar.json'

/**
 * Task #757 part 3: every key the on-account surfaces read resolves in all
 * three locales to a real, non-empty string (a missing key would render the
 * raw key path to the clinic).
 */

const KEYS = [
  'payments.treatmentInProgress',
  'payments.paidOnAccount',
  'payments.leftToPay',
  'payments.treatmentBudgetsCount',
  'budgets.moneyPaidOnAccount',
  'budgets.moneyLeftToPay',
  'appointments.form.paidOnAccountOfBudgetHint',
]

const read = (locale: unknown, key: string): unknown =>
  key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale)

const LOCALES = { es: esLocale, en: enLocale, ar: arLocale }

describe('#757 on-account i18n keys', () => {
  for (const [name, locale] of Object.entries(LOCALES)) {
    for (const key of KEYS) {
      it(`${name}: ${key} is a non-empty string and not the key`, () => {
        const value = read(locale, key)
        expect(typeof value).toBe('string')
        expect((value as string).trim().length).toBeGreaterThan(0)
        expect(value).not.toBe(key)
      })
    }
  }

  it('the count label keeps its {{count}} placeholder in every locale', () => {
    for (const locale of Object.values(LOCALES)) {
      expect(read(locale, 'payments.treatmentBudgetsCount')).toContain('{{count}}')
    }
  })
})
