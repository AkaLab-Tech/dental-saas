/**
 * i18n check for task #783: the Owner promotion dialog, the plan-limit message
 * and the PIN reset dialog read these users.* keys, so each must exist, be a
 * non-empty string and keep its interpolation placeholders in every locale.
 */
import { describe, it, expect } from 'vitest'
import es from './locales/es.json'
import en from './locales/en.json'
import ar from './locales/ar.json'

const locales = { es, en, ar } as const

const usersOf = (dict: unknown) => (dict as { users: Record<string, unknown> }).users

const KEYS_AND_PLACEHOLDERS: Record<string, string[]> = {
  promoteOwnerTitle: [],
  promoteOwnerMessage: ['{{name}}'],
  promoteOwnerConfirm: [],
  adminLimitReached: ['{{limit}}'],
  changePin: [],
  changePinTitle: ['{{name}}'],
  changePinHelp: ['{{name}}'],
}

describe('task #783 i18n keys', () => {
  for (const [code, dict] of Object.entries(locales)) {
    for (const [key, placeholders] of Object.entries(KEYS_AND_PLACEHOLDERS)) {
      it(`${code} defines users.${key} with ${placeholders.join(', ') || 'no placeholders'}`, () => {
        const value = usersOf(dict)[key]
        expect(value, `${code}.json lacks users.${key}`).toBeTypeOf('string')
        expect((value as string).trim().length, `${code}.json users.${key} is empty`).toBeGreaterThan(0)
        for (const ph of placeholders) {
          expect(value as string, `${code}.json users.${key} lacks ${ph}`).toContain(ph)
        }
      })
    }
  }
})
