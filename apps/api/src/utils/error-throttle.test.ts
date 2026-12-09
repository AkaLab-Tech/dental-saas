import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createErrorThrottle } from './error-throttle.js'

describe('createErrorThrottle', () => {
  const onFirst = vi.fn()
  const onSummary = vi.fn()
  const make = () => createErrorThrottle({ windowMs: 60_000, onFirst, onSummary })

  beforeEach(() => {
    vi.useFakeTimers()
    onFirst.mockReset()
    onSummary.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it('logs 100 identical errors in one minute as at most 2 lines, the summary carrying the count', () => {
    const t = make()
    for (let i = 0; i < 100; i++) t.report(new Error('WRONGPASS'))
    vi.advanceTimersByTime(60_000)

    expect(onFirst).toHaveBeenCalledTimes(1)
    expect(onSummary).toHaveBeenCalledTimes(1)
    expect(onSummary).toHaveBeenCalledWith('WRONGPASS', 99)
  })

  it('logs a different message immediately', () => {
    const t = make()
    t.report(new Error('A'))
    t.report(new Error('B'))
    expect(onFirst).toHaveBeenCalledTimes(2)
  })

  it('emits no summary when nothing repeated', () => {
    const t = make()
    t.report(new Error('A'))
    vi.advanceTimersByTime(60_000)
    expect(onSummary).not.toHaveBeenCalled()
  })

  it('logs the next occurrence in full after the window closes', () => {
    const t = make()
    t.report(new Error('A'))
    vi.advanceTimersByTime(60_000)
    t.report(new Error('A'))
    expect(onFirst).toHaveBeenCalledTimes(2)
  })

  it('reset forgets pending counts so a recovered connection starts clean', () => {
    const t = make()
    t.report(new Error('A'))
    t.report(new Error('A'))
    t.reset()
    vi.advanceTimersByTime(60_000)
    expect(onSummary).not.toHaveBeenCalled()
    t.report(new Error('A'))
    expect(onFirst).toHaveBeenCalledTimes(2)
  })
})
