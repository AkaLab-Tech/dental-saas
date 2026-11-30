/**
 * i18n key-parity check for task #610 (one payment ledger per patient: chair
 * payments and advances in a single table with a reconciliation block). Every
 * new or retitled key must exist in es, en and ar, and the interpolated ones
 * must keep their slots. If a locale drifts, the Payments tab renders a raw
 * key, or (for ar) the English fallback inside an RTL layout, or a row origin
 * loses its date / the truncation notice loses the "X of Y" numbers.
 *
 * `payments.origin.*` is reached through a template-literal key
 * (t(`payments.origin.${paymentOrigin(payment)}`)), which no lint rule or key
 * extraction can see, so these three are asserted by name and not only inside
 * a generic sweep.
 */
import { describe, it, expect } from 'vitest'
import es from './locales/es.json'
import en from './locales/en.json'
import ar from './locales/ar.json'

const locales = { es, en, ar } as const
const localeCodes = Object.keys(locales)

function getByPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, segment) => {
    if (acc && typeof acc === 'object' && segment in acc) {
      return (acc as Record<string, unknown>)[segment]
    }
    return undefined
  }, obj)
}

function value(code: string, key: string): unknown {
  return getByPath((locales as Record<string, unknown>)[code], key)
}

function expectNonEmptyString(code: string, key: string): string {
  const v = value(code, key)
  expect(v, `${code}.json is missing "${key}"`).toBeTypeOf('string')
  expect((v as string).trim().length, `${code}.json has an empty value for "${key}"`).toBeGreaterThan(0)
  return v as string
}

const ORIGIN_KEYS = [
  'payments.origin.appointment',
  'payments.origin.convertedFromCancelled',
  'payments.origin.standalone',
] as const

const RECONCILIATION_KEYS = [
  'payments.reconciliation.title',
  'payments.reconciliation.charged',
  'payments.reconciliation.paid',
  'payments.reconciliation.differenceUnpaid',
  'payments.reconciliation.differenceOverpaid',
  'payments.reconciliation.differenceEven',
  'payments.reconciliation.disclaimer',
] as const

const RETITLED_KEYS = [
  'patients.tabs.payments',
  'payments.title',
  'payments.subtitle',
  'payments.noPayments',
] as const

const ALL_KEYS = [...ORIGIN_KEYS, ...RECONCILIATION_KEYS, 'payments.truncated', ...RETITLED_KEYS] as const

describe('task #610 i18n — key list is not vacuous', () => {
  it('covers exactly the 3 + 7 + 1 new keys and 4 retitled keys, in 3 locales', () => {
    expect(ORIGIN_KEYS).toHaveLength(3)
    expect(RECONCILIATION_KEYS).toHaveLength(7)
    expect(RETITLED_KEYS).toHaveLength(4)
    expect(ALL_KEYS).toHaveLength(15)
    expect(new Set(ALL_KEYS).size).toBe(15)
    expect(localeCodes).toEqual(['es', 'en', 'ar'])
  })
})

describe('task #610 i18n — payments.origin.* (template-literal keys)', () => {
  describe.each(ORIGIN_KEYS)('%s', (key) => {
    it.each(localeCodes)('%s has it as a string carrying {{date}}', (code) => {
      const v = expectNonEmptyString(code, key)
      expect(v, `${code}.json "${key}" lost its {{date}} slot`).toContain('{{date}}')
    })
  })
})

describe('task #610 i18n — payments.reconciliation.*', () => {
  describe.each(RECONCILIATION_KEYS)('%s', (key) => {
    it.each(localeCodes)('%s has it as a non-empty string', (code) => {
      expectNonEmptyString(code, key)
    })
  })
})

describe('task #610 i18n — payments.truncated', () => {
  it.each(localeCodes)('%s has it with {{shown}} and {{total}}', (code) => {
    const v = expectNonEmptyString(code, 'payments.truncated')
    expect(v, `${code}.json "payments.truncated" lost {{shown}}`).toContain('{{shown}}')
    expect(v, `${code}.json "payments.truncated" lost {{total}}`).toContain('{{total}}')
  })
})

describe('task #610 i18n — retitled tab and screen strings', () => {
  describe.each(RETITLED_KEYS)('%s', (key) => {
    it.each(localeCodes)('%s has it as a non-empty string', (code) => {
      expectNonEmptyString(code, key)
    })
  })

  it.each(localeCodes)('%s payments.subtitle does not describe the screen as advances-only', (code) => {
    const subtitle = expectNonEmptyString(code, 'payments.subtitle')
    // es: adelanto/anticipo; en: advance; ar: دفعة مقدمة / مقدماً / سلفة
    expect(subtitle, `${code}.json subtitle still frames the screen as advances`).not.toMatch(
      /adelanto|anticipo|advance|مقدم|سلف/i,
    )
  })
})

describe('task #610 i18n — delete vs reverse confirmations stay distinct', () => {
  it.each(localeCodes)('%s deleteConfirm and reverseConsultationConfirm differ', (code) => {
    const del = expectNonEmptyString(code, 'payments.deleteConfirm')
    const rev = expectNonEmptyString(code, 'payments.reverseConsultationConfirm')
    expect(del, `${code}.json uses the same text for both confirmations`).not.toBe(rev)
  })
})
