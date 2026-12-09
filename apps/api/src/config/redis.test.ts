import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Handler = (...args: unknown[]) => void

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  ctor: vi.fn(),
  connect: vi.fn(),
  envState: { REDIS_URL: 'redis://localhost:6379' as string | undefined, NODE_ENV: 'production' },
  log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

vi.mock('ioredis', () => ({
  Redis: class {
    constructor(...args: unknown[]) {
      h.ctor(...args)
    }
    on(event: string, handler: Handler) {
      h.handlers[event] = handler
      return this
    }
    connect() {
      return h.connect()
    }
  },
}))
vi.mock('./env.js', () => ({ env: h.envState }))
vi.mock('../utils/logger.js', () => ({ logger: h.log }))

async function load() {
  vi.resetModules()
  return (await import('./redis.js')).getRedisClient
}

describe('getRedisClient', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.handlers = {}
    h.ctor.mockReset()
    h.connect.mockReset().mockResolvedValue(undefined)
    h.log.error.mockReset()
    h.log.info.mockReset()
    h.envState.REDIS_URL = 'redis://localhost:6379'
    h.envState.NODE_ENV = 'production'
  })
  afterEach(() => vi.useRealTimers())

  it('returns null under NODE_ENV=test without building a client', async () => {
    h.envState.NODE_ENV = 'test'
    const getRedisClient = await load()
    expect(getRedisClient()).toBeNull()
    expect(h.ctor).not.toHaveBeenCalled()
  })

  it('returns null when REDIS_URL is unset', async () => {
    h.envState.REDIS_URL = undefined
    const getRedisClient = await load()
    expect(getRedisClient()).toBeNull()
    expect(h.ctor).not.toHaveBeenCalled()
  })

  it('keeps the client options that make the limiter fail open', async () => {
    const getRedisClient = await load()
    getRedisClient()
    expect(h.ctor).toHaveBeenCalledWith('redis://localhost:6379', {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: true,
      commandTimeout: 500,
    })
    expect(h.connect).toHaveBeenCalledTimes(1)
  })

  it('returns the same client on repeated calls', async () => {
    const getRedisClient = await load()
    expect(getRedisClient()).toBe(getRedisClient())
    expect(h.ctor).toHaveBeenCalledTimes(1)
  })

  it('logs a burst of identical errors once in full plus one summary with the count per minute', async () => {
    const getRedisClient = await load()
    getRedisClient()
    const err = new Error('connect ECONNREFUSED 127.0.0.1:6379')
    for (let i = 0; i < 50; i++) h.handlers.error(err)

    expect(h.log.error).toHaveBeenCalledTimes(1)
    expect(h.log.error).toHaveBeenCalledWith({ err }, 'Redis client error')

    vi.advanceTimersByTime(60_000)
    expect(h.log.error).toHaveBeenCalledTimes(2)
    expect(h.log.error).toHaveBeenLastCalledWith(
      'Redis client error repeated 49 times in the last 60s: connect ECONNREFUSED 127.0.0.1:6379'
    )
  })

  it('logs "Redis client ready" on reconnection and resets the throttle', async () => {
    const getRedisClient = await load()
    getRedisClient()
    const err = new Error('connect ECONNREFUSED')
    h.handlers.error(err)
    h.handlers.error(err)
    h.handlers.ready()

    expect(h.log.info).toHaveBeenCalledWith('Redis client ready')

    // After reset the same error is a fresh first occurrence, and the old window emits no summary.
    h.handlers.error(err)
    expect(h.log.error).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(60_000)
    expect(h.log.error).toHaveBeenCalledTimes(2)
  })

  it('logs a failed initial connect and still returns the client', async () => {
    const failure = new Error('nope')
    h.connect.mockRejectedValue(failure)
    const getRedisClient = await load()
    expect(getRedisClient()).not.toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.log.error).toHaveBeenCalledWith(
      { err: failure },
      'Redis connection failed; rate limiting falls back to no-op'
    )
  })
})
