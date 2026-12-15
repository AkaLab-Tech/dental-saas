import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type { Locator } from '@playwright/test'
import { AUTH_STATE_PATH } from '../global-setup'

const API_BASE_URL = process.env.VITE_API_URL || 'http://localhost:5001'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Worktree-root .task-log/screenshots (gitignored, local artifacts only). */
export const SHOTS = path.resolve(__dirname, '../../../../.task-log/screenshots')

export const MONEY_INVALID = /El monto no es un número válido/

export async function api(method: string, route: string, body?: unknown) {
  const { accessToken } = JSON.parse(readFileSync(AUTH_STATE_PATH, 'utf-8'))
  const res = await fetch(`${API_BASE_URL}/api${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${route} failed (${res.status}): ${await res.text()}`)
  const json = await res.json()
  return json.data ?? json
}

async function typeOnce(field: Locator, text: string) {
  await field.focus()
  await field.page().keyboard.press('ControlOrMeta+A')
  if (text === '') {
    await field.page().keyboard.press('Backspace')
  } else {
    await field.pressSequentially(text)
  }
}

/**
 * Select the whole field and type over it, one keystroke at a time.
 *
 * Under load Chromium has been seen to deliver one extra keystroke ("1500.50"
 * ending as "1500.500"). A TEXT field that does not show exactly what was typed
 * is typed again, up to twice, and every retry is printed; a deterministic
 * difference survives the retries and is still reported by the payload assert.
 * A type="number" field is never retried: the unfixed tree legitimately shows
 * something else there ("1.500,00" becomes "1.50000"), and that is the evidence.
 */
export async function typeOver(field: Locator, text: string) {
  await typeOnce(field, text)
  if ((await field.getAttribute('type')) !== 'text') return
  for (let attempt = 1; attempt <= 2; attempt++) {
    const shown = await field.inputValue()
    if (shown === text) return
    console.log(`TYPE_RETRY ${attempt}: typed ${JSON.stringify(text)} but field shows ${JSON.stringify(shown)}`)
    await typeOnce(field, text)
  }
}
