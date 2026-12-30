/**
 * i18n check for task #813 (lab work views, restore dialog, delete warnings).
 * The new `labworks.*` keys must exist in es, en and ar, differ per locale and
 * keep the same interpolation placeholders.
 */
import { describe, it, expect } from 'vitest'
import es from './locales/es.json'
import en from './locales/en.json'
import ar from './locales/ar.json'

const locales = { es, en, ar } as const

const NEW_KEYS: Record<string, string[]> = {
  'emptyState.outstanding': [],
  'emptyState.received': [],
  'emptyState.deleted': [],
  deleteChargeWarning: ['amount', 'patient'],
  deleteNotReceivedHint: [],
  restoreLabwork: [],
  restoreConfirmMessage: ['amount', 'patient'],
  loadMore: [],
  'views.label': [],
  'views.outstanding': [],
  'views.received': [],
  'views.all': [],
  'views.deleted': [],
  'toast.received': [],
}

function read(dict: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], dict)
}

describe.each(Object.entries(NEW_KEYS))('task #813 i18n key "labworks.%s"', (key, placeholders) => {
  const values = Object.entries(locales).map(([code, dict]) => ({
    code,
    value: read(dict, `labworks.${key}`) as string,
  }))

  it('is a non-empty string with its placeholders in es, en and ar', () => {
    for (const { code, value } of values) {
      expect(value, `${code}.json labworks.${key} is missing`).toBeTypeOf('string')
      expect(value.trim().length, `${code}.json labworks.${key} is empty`).toBeGreaterThan(0)
      const found = [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
      expect(found, `${code}.json labworks.${key} placeholders`).toEqual(placeholders)
    }
  })

  it('has a distinct value per locale', () => {
    expect(new Set(values.map((v) => v.value)).size).toBe(3)
  })
})
