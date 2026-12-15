import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/authed'
import { AUTH_STATE_PATH } from './global-setup'

const API_BASE_URL = process.env.VITE_API_URL || 'http://localhost:5001'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.resolve(__dirname, '../../../.task-log/screenshots')

/**
 * Task #587: a partially paid costed visit must say so on the agenda card.
 *
 * Synthetic data only, created through the API and found by a unique last name:
 *   A. cost 2300 with 1800 on account  -> "Parcial" badge + "Aplicado: 1800 de 2300"
 *   B. cost 700 with nothing paid      -> no applied-of line
 */

async function api(method: string, route: string, body?: unknown) {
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

const money = (n: number) =>
  new RegExp(
    `[A-Z]{3}\\s*${n.toLocaleString('en-US', { minimumFractionDigits: 2 }).replace(/\./g, '\\.')}`
  )

function slot(hour: number) {
  const start = new Date()
  start.setHours(hour, 0, 0, 0)
  return {
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
  }
}

/**
 * The reused doctor may already have visits today, so try successive free slots until the API
 * accepts one (a TIME_CONFLICT is the only refusal that is retried).
 */
async function bookFirstFreeSlot(body: Record<string, unknown>, fromHour: number) {
  for (let hour = fromHour; hour < 22; hour++) {
    try {
      return await api('POST', '/appointments', { ...body, ...slot(hour) })
    } catch (e) {
      if (!String(e).includes('TIME_CONFLICT')) throw e
    }
  }
  throw new Error('no free slot today for the reused doctor')
}

const todayAgendaCard = (page: Page, lastName: string) =>
  page
    .getByRole('heading', { name: /^hoy$/i, level: 3 })
    .locator('xpath=following-sibling::div[1]')
    .locator('div')
    .filter({ hasText: new RegExp(lastName) })
    .first()

test.setTimeout(240_000)
test('agenda card shows the partial badge and the applied-of line for a partly paid visit (#587)', async ({
  authedPage: page,
}) => {
  const tag = `${Date.now()}`
  // The e2e tenant is capped at 10 doctors, so reuse one that already works today.
  const list = await api('GET', '/doctors')
  const doctors = (Array.isArray(list) ? list : (list.doctors ?? list.items ?? [])) as {
    id: string
    workingDays?: string[]
  }[]
  const todayCode = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date().getDay()]
  const doctor = doctors.find((d) => d.workingDays?.includes(todayCode))
  if (!doctor) throw new Error(`no existing doctor works on ${todayCode}`)

  // A. cost 2300, 1800 paid on account (applied by FIFO)
  const lastA = `Parcial${tag}`
  const patientA = await api('POST', '/patients', { firstName: 'E2E', lastName: lastA })
  await bookFirstFreeSlot({ patientId: patientA.id, doctorId: doctor.id, cost: 2300 }, 6)
  await api('POST', `/patients/${patientA.id}/payments`, {
    amount: 1800,
    date: new Date().toISOString(),
  })

  // B. cost 700, nothing paid
  const lastB = `SinPago${tag}`
  const patientB = await api('POST', '/patients', { firstName: 'E2E', lastName: lastB })
  await bookFirstFreeSlot({ patientId: patientB.id, doctorId: doctor.id, cost: 700 }, 6)

  await page.goto('/appointments')
  await expect(page.getByRole('heading', { name: /citas/i, level: 1 })).toBeVisible({
    timeout: 90_000,
  })

  const cardA = todayAgendaCard(page, lastA)
  const cardB = todayAgendaCard(page, lastB)
  await expect(cardA).toBeVisible()
  await expect(cardB).toBeVisible()

  const amountA = cardA.getByTestId('appointment-amount')
  await expect(amountA).toContainText(money(2300))
  await expect(amountA).toContainText(/parcial/i)
  await expect(amountA).toContainText(/Aplicado:/)
  await expect(amountA).toContainText(money(1800))
  console.log(`CARD_A: ${(await cardA.innerText()).replace(/\n/g, ' | ')}`)

  const amountB = cardB.getByTestId('appointment-amount')
  await expect(amountB).toContainText(money(700))
  await expect(amountB).not.toContainText(/Aplicado:/)
  console.log(`CARD_B: ${(await cardB.innerText()).replace(/\n/g, ' | ')}`)

  await page.screenshot({ path: `${SHOTS}/587-01-agenda-partial-payment.png`, fullPage: true })
  await cardA.screenshot({ path: `${SHOTS}/587-02-card-partial.png` })
  await cardB.screenshot({ path: `${SHOTS}/587-03-card-unpaid.png` })
})
