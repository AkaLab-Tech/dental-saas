import { describe, it, expect, vi, beforeEach } from 'vitest'
import { loopbackAgent } from '../test/loopback.js'

// Unit coverage for the DB-error branch of GET /api/health, which the
// existing health.integration.test.ts (real DB, always healthy) can't
// exercise. We mock @dental/database's prisma.$queryRaw at the seam the
// route actually depends on, so we can control both the success and
// failure paths deterministically.
const queryRawMock = vi.fn()

vi.mock('@dental/database', () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
  },
  Prisma: {
    JsonNull: { __brand: 'JsonNull' }, // referenced by doctor.service.ts at import time
  },
  // Referenced at import time by labworks.ts (z.nativeEnum(LabworkStatus))
  LabworkStatus: { PENDING: 'PENDING', SENT: 'SENT', IN_PROGRESS: 'IN_PROGRESS', RECEIVED: 'RECEIVED' },
}))

describe('GET /api/health (unit, mocked DB)', () => {
  beforeEach(() => {
    queryRawMock.mockReset()
  })

  it('returns 200 {status: ok} when SELECT 1 succeeds', async () => {
    queryRawMock.mockResolvedValue([{ '?column?': 1 }])
    const { app } = await import('../app.js')

    const response = await (await loopbackAgent(app)).get('/api/health')

    expect(response.status).toBe(200)
    expect(response.body.status).toBe('ok')
    expect(typeof response.body.timestamp).toBe('string')
    expect(typeof response.body.uptime).toBe('number')
    expect(queryRawMock).toHaveBeenCalledTimes(1)
  })

  it('returns 503 {status: unhealthy} when SELECT 1 throws', async () => {
    queryRawMock.mockRejectedValue(new Error('connection terminated unexpectedly'))
    const { logger } = await import('../utils/logger.js')
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const { app } = await import('../app.js')

    const response = await (await loopbackAgent(app)).get('/api/health')

    expect(response.status).toBe(503)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(response.body.status).toBe('unhealthy')
    expect(typeof response.body.timestamp).toBe('string')
    expect(typeof response.body.uptime).toBe('number')
    expect(queryRawMock).toHaveBeenCalledTimes(1)
  })
})
