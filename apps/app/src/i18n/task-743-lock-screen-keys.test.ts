/**
 * i18n checks for task #743 (the lock screen opens a profile without a PIN
 * directly, so the PIN-provisioning copy it used is gone).
 */
import { describe, it, expect } from 'vitest'
import es from './locales/es.json'
import en from './locales/en.json'
import ar from './locales/ar.json'

const locales = { es, en, ar } as const

function getByPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, segment) => {
    if (acc && typeof acc === 'object' && segment in acc) {
      return (acc as Record<string, unknown>)[segment]
    }
    return undefined
  }, obj)
}

describe('task #743 i18n keys', () => {
  it.each(['pin.provisionedEnterToContinue', 'pin.provisionNotAllowed'])(
    'no longer defines %s in any locale',
    (key) => {
      for (const [code, dict] of Object.entries(locales)) {
        expect(getByPath(dict, key), `${code}.json still has "${key}"`).toBeUndefined()
      }
    }
  )

  it('defines lock.openProfileError as a non-empty string in es, en, and ar', () => {
    for (const [code, dict] of Object.entries(locales)) {
      const value = getByPath(dict, 'lock.openProfileError')
      expect(value, `${code}.json is missing "lock.openProfileError"`).toBeTypeOf('string')
      expect(
        (value as string).trim().length,
        `${code}.json has an empty "lock.openProfileError"`
      ).toBeGreaterThan(0)
    }
  })

  it.each([
    'pin.setupDescription',
    'pin.enterNew',
    'pin.confirmPin',
    'pin.mismatch',
    'pin.saveError',
    'pin.startOver',
  ])('keeps %s, which PinSetupModal still uses', (key) => {
    for (const [code, dict] of Object.entries(locales)) {
      const value = getByPath(dict, key)
      expect(value, `${code}.json is missing "${key}"`).toBeTypeOf('string')
      expect((value as string).trim().length).toBeGreaterThan(0)
    }
  })
})
