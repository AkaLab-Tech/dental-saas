import { test, expect, type Page, type TestInfo } from '@playwright/test'

// #798: the access token expired while the screen was locked. The lock screen's
// profile list and open-profile calls are session-bound /auth/* routes, and a
// 401 on them must go through the silent refresh like any other request. The
// shared e2e API keeps its normal token lifetime; the expiry is simulated by
// seeding an access token that is not a JWT (the server answers 401) next to
// the tenant's real refresh token.

const API = process.env.VITE_API_URL || 'http://localhost:5001'
const PASSWORD = 'E2ePassword123!'

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json' },
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status} ${JSON.stringify(body)}`)
  return body
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true })
}

test('opening a profile works after the access token expired while locked', async ({ page }, testInfo) => {
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const body = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `owner-${runId}@example.com`,
      password: PASSWORD,
      firstName: 'Duena',
      lastName: 'Expirada',
      clinicName: `E2E Expired Clinic ${runId}`,
      clinicSlug: `e2e-expired-${runId}`,
    }),
  })

  const auth = JSON.stringify({
    state: {
      user: body.user,
      accessToken: 'expired-access-token-not-a-jwt',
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

  const refreshRequest = page.waitForRequest(
    (r) => r.url().includes('/api/auth/refresh') && r.method() === 'POST'
  )
  const openProfile = page.waitForResponse(
    (r) =>
      r.url().includes('/api/auth/open-profile') &&
      r.request().method() === 'POST' &&
      r.status() === 200
  )

  await page.goto('/')
  await refreshRequest

  await expect(page.getByText('Selecciona tu perfil para continuar')).toBeVisible()
  const card = page.getByRole('button', { name: /Duena Expirada/ })
  await expect(card).toBeVisible()
  await expect(card.getByText('Sin PIN')).toBeVisible()
  await expect(page.getByText(/No se pudieron actualizar los perfiles/)).toHaveCount(0)
  await shot(page, testInfo, 'lock-screen-expired-token-card')

  await card.click()

  await openProfile
  await expect(page.getByText('La sesión expiró. Vuelve a iniciar sesión.')).toHaveCount(0)
  await expect(page.getByText('Selecciona tu perfil para continuar')).toHaveCount(0)
  await expect(page.locator('aside')).toBeVisible()
  await shot(page, testInfo, 'lock-screen-expired-token-unlocked')
})
