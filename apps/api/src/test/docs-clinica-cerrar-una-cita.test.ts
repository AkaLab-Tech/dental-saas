import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Task #729 (part 7): the clinic document for closing a visit is a deliverable,
 * so its prose is asserted. Every quoted UI label and message is compared with
 * the CURRENT value in the es locale file, read at test time: renaming a label
 * turns this red instead of leaving the clinic a document naming a button that
 * no longer exists. One assertion per `it()` so each can be seen failing.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const DOC = resolve(REPO_ROOT, 'docs/clinica/cerrar-una-cita.md')
const ES = resolve(REPO_ROOT, 'apps/app/src/i18n/locales/es.json')

const doc = () => readFileSync(DOC, 'utf8')

function esValue(path: string): string {
  let node: unknown = JSON.parse(readFileSync(ES, 'utf8'))
  for (const key of path.split('.')) {
    node = (node as Record<string, unknown> | undefined)?.[key]
  }
  if (typeof node !== 'string' || node.length === 0) {
    throw new Error(`es.json has no string at ${path}`)
  }
  return node
}

const LABEL_KEYS = [
  'appointments.markCompleted',
  'appointments.complete.workQuestion',
  'appointments.complete.outcome.PENDING',
  'appointments.complete.outcome.IN_PROGRESS',
  'appointments.complete.outcome.EXECUTED',
  'appointments.complete.confirm',
  'appointments.complete.alreadyExecuted',
  'appointments.editAppointment',
  'appointments.statusLabel',
  'appointments.status.completed',
]

const MESSAGE_KEYS = [
  'appointments.errors.visitOutcomesRequired',
  'appointments.errors.visitAlreadyCompleted',
]

describe('docs/clinica/cerrar-una-cita.md (#729)', () => {
  it('exists', () => {
    expect(existsSync(DOC)).toBe(true)
  })

  it('is written in Spanish', () => {
    const text = doc()
    for (const marker of ['cita', ' que ', ' el ', ' no ', 'trabajo', 'Hacé']) {
      expect(text).toContain(marker)
    }
    for (const english of [' the ', ' appointment ', ' button ']) {
      expect(text.toLowerCase()).not.toContain(english)
    }
  })

  for (const key of LABEL_KEYS) {
    it(`quotes the label ${key} as it is in es.json`, () => {
      expect(doc()).toContain(esValue(key))
    })
  }

  for (const key of MESSAGE_KEYS) {
    it(`quotes the message ${key} as it is in es.json`, () => {
      expect(doc()).toContain(esValue(key))
    })
  }

  it('contains no digit at all', () => {
    expect(doc()).not.toMatch(/\d/)
  })

  for (const word of ['Costo', 'Monto abonado', 'anticipo', 'Entregas']) {
    it(`does not contain "${word}"`, () => {
      expect(doc()).not.toContain(word)
    })
  }

  it('contains no em dash', () => {
    expect(doc()).not.toContain('—')
  })

  it('contains no semicolon', () => {
    expect(doc()).not.toContain(';')
  })
})
