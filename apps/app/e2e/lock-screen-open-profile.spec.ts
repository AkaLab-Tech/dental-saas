import { test, expect, type Page, type TestInfo } from '@playwright/test'

// Lock screen entry for a profile with no PIN (#743). Each test mints its own
// tenant through the public register endpoint, so nothing touches another
// tenant's rows.

const API = process.env.VITE_API_URL || 'http://localhost:5001'
const PASSWORD = 'E2ePassword123!'

async function api(path: string, init: RequestInit & { token?: string } = {}) {
  const { token, ...rest } = init
  const res = await fetch(`${API}${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`${rest.method ?? 'GET'} ${path} -> ${res.status} ${JSON.stringify(body)}`)
  return body
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true })
}

test('a profile with no PIN enters straight from the lock screen', async ({ page }, testInfo) => {
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const body = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `owner-${runId}@example.com`,
      password: PASSWORD,
      firstName: 'Duena',
      lastName: 'SinPin',
      clinicName: `E2E Lock Clinic ${runId}`,
      clinicSlug: `e2e-lock-${runId}`,
    }),
  })

  const auth = JSON.stringify({
    state: {
      user: body.user,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      isAuthenticated: true,
    },
    version: 0,
  })
  const lock = JSON.stringify({
    state: { isLocked: true, autoLockMinutes: 5, profileToken: null, activeUser: null },
    version: 0,
  })
  await page.addInitScript(
    ([a, l]) => {
      window.sessionStorage.setItem('dental-auth', a)
      window.sessionStorage.setItem('dental-lock', l)
    },
    [auth, lock]
  )

  const openProfile = page.waitForResponse(
    (r) => r.url().includes('/api/auth/open-profile') && r.request().method() === 'POST'
  )

  await page.goto('/')
  await expect(page.getByText('Selecciona tu perfil para continuar')).toBeVisible()
  const card = page.getByRole('button', { name: /Duena SinPin/ })
  await expect(card).toBeVisible()
  await expect(card.getByText('Sin PIN')).toBeVisible()
  await shot(page, testInfo, 'lock-screen-sin-pin-card')

  await card.click()

  expect((await openProfile).status()).toBe(200)
  // No keypad, no PIN-setup step: the lock screen is gone.
  await expect(page.getByText('Selecciona tu perfil para continuar')).toHaveCount(0)
  await expect(page.getByText('Ingresa tu PIN de 4 dígitos')).toHaveCount(0)
  await expect(page.locator('aside')).toBeVisible()
  await shot(page, testInfo, 'lock-screen-sin-pin-direct-entry')
})
