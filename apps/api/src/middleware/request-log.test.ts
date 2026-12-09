import { describe, it, expect } from 'vitest'
import { shouldLogRequest } from './request-log.js'

describe('shouldLogRequest', () => {
  it('skips GET /api/health', () => {
    expect(shouldLogRequest({ method: 'GET', path: '/api/health' })).toBe(false)
  })

  it('skips OPTIONS on any path', () => {
    expect(shouldLogRequest({ method: 'OPTIONS', path: '/api/patients' })).toBe(false)
  })

  it('logs normal GET and POST requests', () => {
    expect(shouldLogRequest({ method: 'GET', path: '/api/patients' })).toBe(true)
    expect(shouldLogRequest({ method: 'POST', path: '/api/auth/login' })).toBe(true)
  })
})
