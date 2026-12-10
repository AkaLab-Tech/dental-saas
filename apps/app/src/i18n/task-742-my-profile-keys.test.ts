import { describe, it, expect } from 'vitest'
import esLocale from './locales/es.json'
import enLocale from './locales/en.json'
import arLocale from './locales/ar.json'

/**
 * Task #742 part 4: the "Mi perfil" page reads the myProfile namespace and
 * nav.myProfile; all three locales must carry the same keys, none empty, and
 * the unrelated "profile" (clinic profile) key must keep its meaning.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Locale = Record<string, any>
const LOCALES: Record<string, Locale> = { es: esLocale, en: enLocale, ar: arLocale }

describe('#742 myProfile i18n keys', () => {
  const esKeys = Object.keys(esLocale.myProfile).sort()

  it('the es namespace is non-trivial', () => {
    expect(esKeys.length).toBeGreaterThanOrEqual(30)
  })

  for (const [name, locale] of Object.entries(LOCALES)) {
    it(`${name}: myProfile has exactly the es keys`, () => {
      expect(Object.keys(locale.myProfile).sort()).toEqual(esKeys)
    })

    it(`${name}: every myProfile value and nav.myProfile is a non-empty string`, () => {
      for (const key of esKeys) {
        const v = locale.myProfile[key]
        expect(typeof v, `${name}.myProfile.${key}`).toBe('string')
        expect(v.trim().length, `${name}.myProfile.${key}`).toBeGreaterThan(0)
      }
      expect(typeof locale.nav.myProfile).toBe('string')
      expect(locale.nav.myProfile.trim().length).toBeGreaterThan(0)
    })
  }

  it('nav.myProfile is "Mi perfil" in es and "My profile" in en', () => {
    expect(esLocale.nav.myProfile).toBe('Mi perfil')
    expect(enLocale.nav.myProfile).toBe('My profile')
  })

  it('the clinic "profile" key (settings.tabs.profile) is unchanged in es', () => {
    expect(esLocale.settings.tabs.profile).toBe('Perfil de Clínica')
  })
})
