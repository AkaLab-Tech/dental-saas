/**
 * i18n checks for task #770 (the forced PinSetupModal in AppLayout is gone,
 * so the PIN-setup copy it used is removed from every locale).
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

describe('task #770 i18n keys', () => {
  it.each(Object.entries(locales))(
    'loads the %s locale non-empty, so the absence checks below are not vacuous',
    (code, dict) => {
      expect(Object.keys(dict).length, `${code}.json loaded empty`).toBeGreaterThan(0)
      expect(getByPath(dict, 'lock.openProfileError'), `${code}.json lacks lock.*`).toBeTypeOf(
        'string'
      )
    }
  )

  it.each([
    'pin.setupTitle',
    'pin.setupDescription',
    'pin.enterNew',
    'pin.confirmPin',
    'pin.mismatch',
    'pin.saveError',
    'pin.startOver',
  ])('no longer defines %s in any locale', (key) => {
    for (const [code, dict] of Object.entries(locales)) {
      expect(getByPath(dict, key), `${code}.json still has "${key}"`).toBeUndefined()
    }
  })
})
