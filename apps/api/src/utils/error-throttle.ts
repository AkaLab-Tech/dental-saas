export interface ErrorThrottleOptions {
  windowMs: number
  onFirst: (error: Error) => void
  onSummary: (message: string, count: number) => void
}

export interface ErrorThrottle {
  report: (error: Error) => void
  reset: () => void
}

/**
 * Logs the first occurrence of each error message in full, counts identical repeats, and emits
 * at most one summary per window per message. A repeating error (e.g. a reconnect loop) cannot
 * flood the log.
 */
export function createErrorThrottle({ windowMs, onFirst, onSummary }: ErrorThrottleOptions): ErrorThrottle {
  const seen = new Map<string, { repeats: number; timer: ReturnType<typeof setTimeout> }>()

  const flush = (message: string) => {
    const entry = seen.get(message)
    if (!entry) return
    seen.delete(message)
    if (entry.repeats > 0) onSummary(message, entry.repeats)
  }

  return {
    report(error) {
      const entry = seen.get(error.message)
      if (entry) {
        entry.repeats += 1
        return
      }
      onFirst(error)
      const timer = setTimeout(() => flush(error.message), windowMs)
      timer.unref()
      seen.set(error.message, { repeats: 0, timer })
    },
    reset() {
      for (const { timer } of seen.values()) clearTimeout(timer)
      seen.clear()
    },
  }
}
