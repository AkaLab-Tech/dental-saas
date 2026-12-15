import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { test, expect } from './fixtures/authed'
import { AUTH_STATE_PATH } from './global-setup'

const API_BASE_URL = process.env.VITE_API_URL || 'http://localhost:5001'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.resolve(__dirname, '../../../.task-log/screenshots')

async function api(method: string, route: string, body?: unknown) {
  const { accessToken } = JSON.parse(readFileSync(AUTH_STATE_PATH, 'utf-8'))
  const res = await fetch(`${API_BASE_URL}/api${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${method} ${route} failed (${res.status}): ${JSON.stringify(json)}`)
  return json.data ?? json
}

/** The e2e tenant is capped at 10 doctors, so reuse one when the cap is reached. */
async function anyDoctor(tag: string): Promise<{ id: string }> {
  const list = await api('GET', '/doctors')
  const doctors = (Array.isArray(list) ? list : list.doctors ?? list.items ?? []) as { id: string }[]
  if (doctors.length >= 10) return doctors[0]
  return api('POST', '/doctors', {
    firstName: 'E2E',
    lastName: `Doc${tag}`,
    workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
  })
}

/**
 * A start time no other spec, earlier attempt or retry can occupy: a day in 2060-2160 picked from the
 * current second (plus the retry index), and an hour that is fixed per test so the two tests of this
 * file never share a slot. The doctor may be reused (10-doctor cap), so the slot itself must be unique.
 */
function uniqueSlot(retry: number, hour: number): Date {
  const dayOffset = (Math.floor(Date.now() / 1000) + retry * 7919) % 36500
  const start = new Date(Date.UTC(2060, 0, 1 + dayOffset, hour, 0, 0, 0))
  return start
}

/**
 * Visit payment on account of an in-progress budget (#757, part 3).
 * Synthetic patient per run, opened by id; no list position is used.
 */
test('visit payment on account: form hint, patient header and budget card', async ({ authedPage: page }, testInfo) => {
  const tag = `${Date.now()}`
  const lastName = `APagarCuenta${tag}`
  const patientId: string = (await api('POST', '/patients', { firstName: 'E2E', lastName })).id
  const doctor = await anyDoctor(tag)
  const budget = await api('POST', `/patients/${patientId}/budgets`, {
    status: 'APPROVED',
    items: [
      { description: `Primera fase ${tag}`, quantity: 1, unitPrice: 500 },
      { description: `Segunda fase ${tag}`, quantity: 1, unitPrice: 500 },
    ],
  })
  const firstItem = (budget.items as { id: string; description: string }[]).find((i) =>
    i.description.startsWith('Primera')
  )!
  // Execute the first phase through a real appointment so the treatment is "in progress".
  const start = uniqueSlot(testInfo.retry, 9)
  const appt = await api('POST', '/appointments', {
    patientId,
    doctorId: doctor.id,
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
    budgetItemIds: [firstItem.id],
  })
  await api('PUT', `/appointments/${appt.id}/mark-done`, { executedBudgetItemIds: [firstItem.id] })

  await page.goto(`/patients/${patientId}`)
  await expect(page.getByRole('heading', { name: new RegExp(lastName), level: 1 })).toBeVisible()
  const tabs = page.getByRole('navigation', { name: 'Tabs' })
  await tabs.getByRole('button', { name: 'Citas' }).click()
  await page.getByRole('button', { name: /nueva cita/i }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()

  const row = dialog.locator('label').filter({ hasText: `Segunda fase ${tag}` })
  await expect(row).toBeVisible()
  await row.getByRole('checkbox').check()
  await dialog
    .locator('label', { hasText: /^Monto abonado \(\$\)$/ })
    .locator('xpath=following-sibling::input[1]')
    .fill('300')
  const hint = dialog.getByTestId('paid-on-account-of-budget-hint')
  await expect(hint).toBeVisible()
  await expect(dialog.getByRole('alert').filter({ hasText: /sin cargo|sin cobro/i })).toHaveCount(0)
  await hint.scrollIntoViewIfNeeded()
  await page.screenshot({ path: path.join(SHOTS, '757-appointment-form-on-account-hint.png') })
})

test('patient header and budget card show on-account figures', async ({ authedPage: page }, testInfo) => {
  const tag = `${Date.now()}`
  const lastName = `EnCurso${tag}`
  const patientId: string = (await api('POST', '/patients', { firstName: 'E2E', lastName })).id
  const doctor = await anyDoctor(tag)
  const budget = await api('POST', `/patients/${patientId}/budgets`, {
    status: 'APPROVED',
    items: [
      { description: `Fase A ${tag}`, quantity: 1, unitPrice: 500 },
      { description: `Fase B ${tag}`, quantity: 1, unitPrice: 500 },
    ],
  })
  const itemA = (budget.items as { id: string; description: string }[]).find((i) =>
    i.description.startsWith('Fase A')
  )!
  const start = uniqueSlot(testInfo.retry, 14)
  const appt = await api('POST', '/appointments', {
    patientId,
    doctorId: doctor.id,
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
    budgetItemIds: [itemA.id],
  })
  await api('PUT', `/appointments/${appt.id}/mark-done`, { executedBudgetItemIds: [itemA.id] })
  // 300 reserved to the budget so the on-account figure is non-zero.
  await api('POST', `/patients/${patientId}/payments`, { amount: 300, budgetId: budget.id, date: new Date().toISOString() })

  await page.goto(`/patients/${patientId}`)
  await expect(page.getByRole('heading', { name: new RegExp(lastName), level: 1 })).toBeVisible()
  const group = page.getByTestId('patient-treatment-on-account')
  await expect(group).toBeVisible()
  await expect(group).toContainText('Tratamiento en curso')
  await expect(group).toContainText('Pagado a cuenta')
  await expect(group).toContainText('Falta pagar')
  await expect(page.getByTestId('treatment-paid-on-account')).toContainText(/300[.,]00/)
  await page.getByTestId('patient-balance').scrollIntoViewIfNeeded()
  await page.screenshot({ path: path.join(SHOTS, '757-patient-header-treatment-on-account.png') })

  await page.getByRole('navigation', { name: 'Tabs' }).getByRole('button', { name: 'Presupuestos' }).click()
  const paid = page.getByTestId('budget-budgets.moneyPaidOnAccount')
  await expect(paid).toBeVisible()
  await expect(paid).toContainText(/300[.,]00/)
  await expect(page.getByTestId('budget-budgets.moneyLeftToPay')).toContainText(/\d/)
  await paid.scrollIntoViewIfNeeded()
  await page.screenshot({ path: path.join(SHOTS, '757-budget-card-on-account.png') })
})
