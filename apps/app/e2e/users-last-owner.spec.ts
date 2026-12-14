import { test, expect, type Page, type TestInfo } from '@playwright/test'

// #780: the API refuses with 409 LAST_OWNER any role change or deactivation
// that would leave the tenant with no active OWNER, and UsersPage names the
// reason. The menu is hidden on the logged-in user's own row, so a sole OWNER
// reaches the error by opening their PIN-less profile on another user's login
// (an ADMIN session carrying the OWNER's profile token). Each test mints its
// own tenant through the public register endpoint.

const API = process.env.VITE_API_URL || 'http://localhost:5001'
const PASSWORD = 'E2ePassword123!'
const LAST_OWNER_MESSAGE = 'Debe quedar al menos un usuario activo con el rol Owner.'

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

/** Sole OWNER (profile with no PIN) opened on an ADMIN's login, page on /users. */
async function openUsersAsSoleOwner(page: Page) {
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const slug = `e2e-lastowner-${runId}`
  const owner = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `owner-${runId}@example.com`,
      password: PASSWORD,
      firstName: 'Unica',
      lastName: 'Duena',
      clinicName: `E2E Last Owner ${runId}`,
      clinicSlug: slug,
    }),
  })
  const adminEmail = `admin-${runId}@example.com`
  await api('/api/users', {
    method: 'POST',
    token: owner.accessToken,
    body: JSON.stringify({
      email: adminEmail,
      password: PASSWORD,
      firstName: 'Segundo',
      lastName: 'Admin',
      role: 'ADMIN',
    }),
  })
  const admin = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: adminEmail, password: PASSWORD, clinicSlug: slug }),
  })
  const profile = await api('/api/auth/open-profile', {
    method: 'POST',
    token: admin.accessToken,
    body: JSON.stringify({ userId: owner.user.id }),
  })

  const auth = JSON.stringify({
    state: {
      user: admin.user,
      accessToken: admin.accessToken,
      refreshToken: admin.refreshToken,
      isAuthenticated: true,
    },
    version: 0,
  })
  const lock = JSON.stringify({
    state: {
      isLocked: false,
      autoLockMinutes: 5,
      profileToken: profile.profileToken,
      activeUser: profile.user,
    },
    version: 0,
  })
  await page.addInitScript(
    ([a, l]) => {
      window.sessionStorage.setItem('dental-auth', a)
      window.sessionStorage.setItem('dental-lock', l)
    },
    [auth, lock]
  )

  await page.goto('/users')
  const ownerRow = page.getByRole('row', { name: /Unica Duena/ })
  await expect(ownerRow).toBeVisible()
  await expect(ownerRow.getByText('Owner', { exact: true })).toBeVisible()
  return ownerRow
}

test('lowering the sole OWNER role shows the last-owner message and keeps OWNER', async ({ page }, testInfo) => {
  const ownerRow = await openUsersAsSoleOwner(page)

  await ownerRow.getByRole('button').click()
  const patch = page.waitForResponse(
    (r) => /\/api\/users\/[^/]+\/role$/.test(r.url()) && r.request().method() === 'PUT'
  )
  await page.getByRole('button', { name: /Admin$/ }).first().click()
  const res = await patch
  expect(res.status()).toBe(409)
  expect((await res.json()).error.code).toBe('LAST_OWNER')

  await expect(page.getByText(LAST_OWNER_MESSAGE)).toBeVisible()
  await expect(page.getByText('Error al actualizar')).toHaveCount(0)
  await expect(ownerRow.getByText('Owner', { exact: true })).toBeVisible()
  await shot(page, testInfo, 'users-last-owner-role-change')
})

test('deactivating the sole OWNER shows the last-owner message and keeps them active', async ({ page }, testInfo) => {
  const ownerRow = await openUsersAsSoleOwner(page)

  await ownerRow.getByRole('button').click()
  const patch = page.waitForResponse(
    (r) => /\/api\/users\/[^/]+$/.test(r.url()) && r.request().method() === 'PUT'
  )
  await page.getByRole('button', { name: 'Desactivar' }).click()
  const res = await patch
  expect(res.status()).toBe(409)
  expect((await res.json()).error.code).toBe('LAST_OWNER')

  await expect(page.getByText(LAST_OWNER_MESSAGE)).toBeVisible()
  await expect(ownerRow.getByText('Activo', { exact: true })).toBeVisible()
  await shot(page, testInfo, 'users-last-owner-deactivate')
})
