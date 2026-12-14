/**
 * i18n check for task #780: users.lastOwnerError is shown when the API refuses
 * to lower or deactivate the tenant's only active OWNER, so it must exist, be
 * a non-empty string and differ from the generic updateError in every locale.
 */
import { describe, it, expect } from 'vitest'
import es from './locales/es.json'
import en from './locales/en.json'
import ar from './locales/ar.json'

const locales = { es, en, ar } as const

type UsersBlock = { lastOwnerError?: unknown; updateError?: unknown }
const usersOf = (dict: unknown) => (dict as { users: UsersBlock }).users

describe('task #780 i18n keys', () => {
  it.each(Object.entries(locales))('%s defines a non-empty users.lastOwnerError', (code, dict) => {
    const value = usersOf(dict).lastOwnerError
    expect(value, `${code}.json lacks users.lastOwnerError`).toBeTypeOf('string')
    expect((value as string).trim().length, `${code}.json users.lastOwnerError is empty`).toBeGreaterThan(0)
  })

  it.each(Object.entries(locales))('%s keeps lastOwnerError distinct from updateError', (code, dict) => {
    const users = usersOf(dict)
    expect(users.updateError, `${code}.json lacks users.updateError`).toBeTypeOf('string')
    expect(users.lastOwnerError).not.toBe(users.updateError)
  })
})
