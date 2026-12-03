import { describe, it, expect, vi } from 'vitest'

// Importing the module builds the logger; stub pino so no transport worker is spawned.
vi.mock('pino', () => ({ pino: vi.fn(() => ({})) }))

import { prettyOptions } from './logger.js'

describe('prettyOptions', () => {
  it('disables colour when stdout is not a terminal (journald)', () => {
    expect(prettyOptions(false).colorize).toBe(false)
  })

  it('enables colour on a terminal', () => {
    expect(prettyOptions(true).colorize).toBe(true)
  })

  it('stamps lines with the full local date, time and UTC offset', () => {
    const { translateTime } = prettyOptions(false)
    expect(translateTime).toBe('SYS:yyyy-mm-dd HH:MM:ss.l o')
    expect(translateTime).toContain('yyyy-mm-dd')
    expect(translateTime).toMatch(/ o$/)
  })

  it('uses the same timestamp format regardless of the terminal', () => {
    expect(prettyOptions(true).translateTime).toBe(prettyOptions(false).translateTime)
  })
})
