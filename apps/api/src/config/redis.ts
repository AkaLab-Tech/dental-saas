import { Redis } from 'ioredis'
import { env } from './env.js'
import { logger } from '../utils/logger.js'
import { createErrorThrottle } from '../utils/error-throttle.js'

let client: Redis | null | undefined

/**
 * Lazily-built shared Redis client, or `null` when Redis must not be used.
 *
 * Returns `null` when REDIS_URL is unset, and also when NODE_ENV === 'test'.
 * A Redis IS reachable in both test environments (ci.yml runs a redis:7-alpine
 * service for test-backend and test-e2e; docker-compose.dev.yml runs one
 * locally), so this is a deliberate choice, not an availability workaround:
 *
 *   - Determinism and isolation. MemoryStore gives each limiter a fresh
 *     per-instance bucket with a working resetAll(), so no state bleeds
 *     between cases, between files, or between runs — which a shared Redis
 *     keyspace, keyed only by prefix + IP, would do.
 *   - Local developers can run the backend suite without bringing
 *     docker-compose.dev.yml up.
 *
 * This is NOT the NODE_ENV bypass that task #254 ruled out. #254 forbade
 * disabling the limiter under test, because a limiter nobody exercises is an
 * untested limiter. Here the limiter still runs in tests with its full
 * behaviour, backed by MemoryStore; only the storage backend differs. Do not
 * read this as licence to branch actual request-handling behaviour on
 * NODE_ENV.
 *
 * The NODE_ENV === 'test' MemoryStore choice above still holds, for the
 * reasons given. Within the main suite the Redis path is exercised only
 * through the fake sendCommand in middleware/rate-limit.test.ts — this
 * function's own behaviour does not change for that. The real Lua script IS
 * covered, separately: middleware/rate-limit.integration.test.ts builds its
 * own client and runs FallbackStore/RedisStore against a real Redis,
 * bypassing this function entirely, guarded by a reachability probe that
 * skips the file when Redis is unreachable.
 */
export function getRedisClient(): Redis | null {
  if (client !== undefined) return client

  if (!env.REDIS_URL || env.NODE_ENV === 'test') {
    client = null
    return client
  }

  client = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    // A dead Redis must degrade the limiter, never wedge the request or the
    // process: bounded retries make commands reject instead of queueing.
    maxRetriesPerRequest: 1,
    // The offline queue absorbs the startup race only: rateLimit() calls
    // store.init() (a SCRIPT LOAD) synchronously at module load, while
    // connect() is still in flight, and with the queue disabled that first
    // command rejected on every healthy cold boot — an error-level log per
    // limiter, per deploy, under perfectly normal conditions, which trains
    // operators to ignore the very signal that reveals a silently-unlimited
    // limiter. commandTimeout is what preserves the fail-fast/fail-open
    // behaviour the disabled queue was there for: when Redis is genuinely
    // down, queued commands reject on the timeout instead of hanging the
    // request, and passOnStoreError lets it through unlimited.
    enableOfflineQueue: true,
    commandTimeout: 500,
  })

  // A dead or misconfigured Redis re-emits the same error on every retry; log it once per
  // minute with a count instead of one multi-line entry every couple of seconds.
  const errorThrottle = createErrorThrottle({
    windowMs: 60_000,
    onFirst: (error) => logger.error({ err: error }, 'Redis client error'),
    onSummary: (message, count) =>
      logger.error(`Redis client error repeated ${count} times in the last 60s: ${message}`),
  })
  client.on('error', (error: Error) => errorThrottle.report(error))
  client.on('ready', () => {
    errorThrottle.reset()
    logger.info('Redis client ready')
  })

  client.connect().catch((error: Error) => {
    logger.error({ err: error }, 'Redis connection failed; rate limiting falls back to no-op')
  })

  return client
}
