/**
 * Task #729, PR 6: the two refusals the API raises when a visit is written
 * against its scheduled work render as localised sentences, never as the raw
 * code. Real i18n (no mock), one language per render, RTL for Arabic.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import i18n, { i18nReady } from '@/i18n'
import { getAppointmentApiErrorMessage } from './appointment-api'
import esLocale from '@/i18n/locales/es.json'
import enLocale from '@/i18n/locales/en.json'
import arLocale from '@/i18n/locales/ar.json'

const LOCALE_FILES = { es: esLocale, en: enLocale, ar: arLocale }

type Code = 'VISIT_OUTCOMES_REQUIRED' | 'VISIT_ALREADY_COMPLETED'

function apiError(code: Code) {
  // The server's own message is deliberately the raw code: a mapped code must
  // never fall through to it.
  return { response: { data: { success: false, error: { code, message: code } } } }
}

function Banner({ code }: { code: Code }) {
  return <p role="alert">{getAppointmentApiErrorMessage(apiError(code))}</p>
}

const EXPECTED: Record<'es' | 'en' | 'ar', Record<Code, string>> = {
  es: {
    VISIT_OUTCOMES_REQUIRED:
      'Cerrá la cita con el botón "Marcar completada" e indicá qué pasó con cada trabajo programado.',
    VISIT_ALREADY_COMPLETED:
      'Esta cita ya está completada. Para registrar más trabajo, asocialo a otra cita.',
  },
  en: {
    VISIT_OUTCOMES_REQUIRED:
      'Complete the appointment with the "Mark as completed" button and say what happened with each scheduled work.',
    VISIT_ALREADY_COMPLETED:
      'This appointment is already completed. To record more work, associate it to another appointment.',
  },
  ar: {
    VISIT_OUTCOMES_REQUIRED: 'أكمل الموعد بزر "تحديد كمكتمل" وحدد ما حدث مع كل عمل مجدول.',
    VISIT_ALREADY_COMPLETED: 'هذا الموعد مكتمل بالفعل. لتسجيل عمل إضافي، اربطه بموعد آخر.',
  },
}

async function switchLocale(code: string) {
  await act(async () => {
    await i18n.changeLanguage(code)
  })
}

describe('visit-close refusals render localised (#729)', () => {
  afterEach(async () => {
    await switchLocale('es')
    document.documentElement.dir = 'ltr'
    document.documentElement.lang = 'es'
  })

  for (const lng of ['es', 'en', 'ar'] as const) {
    for (const code of ['VISIT_OUTCOMES_REQUIRED', 'VISIT_ALREADY_COMPLETED'] as const) {
      it(`${lng}: ${code} renders its ${lng} sentence, not the raw code`, async () => {
        await i18nReady
        await switchLocale(lng)

        render(<Banner code={code} />)

        const text = screen.getByRole('alert').textContent
        expect(text).toBe(EXPECTED[lng][code])
        expect(text).not.toContain(code)
        expect(text).not.toContain('appointments.errors.')
        expect(document.documentElement.dir).toBe(lng === 'ar' ? 'rtl' : 'ltr')
        expect(document.documentElement.lang).toBe(lng)
      })
    }
  }

  for (const lng of ['es', 'en', 'ar'] as const) {
    it(`${lng}: VISIT_OUTCOMES_REQUIRED names the button, read from the ${lng} locale file`, () => {
      const button = LOCALE_FILES[lng].appointments.markCompleted
      expect(button.length).toBeGreaterThan(0)
      expect(LOCALE_FILES[lng].appointments.errors.visitOutcomesRequired).toContain(button)
      expect(EXPECTED[lng].VISIT_OUTCOMES_REQUIRED).toContain(button)
    })
  }

  it('the six sentences are pairwise distinct (no locale falls back to another)', () => {
    const all = Object.values(EXPECTED).flatMap((byCode) => Object.values(byCode))
    expect(all).toHaveLength(6)
    expect(new Set(all).size).toBe(6)
  })
})
