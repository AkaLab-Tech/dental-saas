import { Router, type IRouter, type Request, type Response } from 'express'
import { z } from 'zod'
import {
  LOGIN_RATE_LIMIT_WINDOW_MS,
  LOGIN_ACCOUNT_RATE_LIMIT,
  createRateLimiter,
  type ResettableStore,
} from '../middleware/rate-limit.js'
import {
  getOwnProfile,
  updateUser,
  changeOwnPassword,
  setOwnPin,
  clearOwnPin,
  type OwnPinResult,
} from '../services/user.service.js'
import { pinLoginTargetRateLimit, pinLoginSessionRateLimit, setPinLimiterTarget } from './auth.js'

const meRouter: IRouter = Router()

// Every handler acts on the effective actor (the active PIN profile, else the
// login) and never on an id from the URL or body — the same resolution
// PUT /users/:id uses for its actor.
function actorId(req: Request): string {
  return req.user!.profileUserId || req.user!.userId
}

const passwordSchema = z
  .string()
  .min(8, { message: 'Password must be at least 8 characters long' })
  .regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w\s]).+$/, {
    message:
      'Password must include at least one uppercase letter, one lowercase letter, one number, and one special character',
  })

const updateMeSchema = z
  .object({
    firstName: z.string().min(1).optional(),
    lastName: z.string().min(1).optional(),
  })
  .strict()

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1),
    newPassword: passwordSchema,
    // The caller's own refresh token: it is the only way to tell which of the
    // user's tokens is the current session's, so it is the one spared.
    refreshToken: z.string().min(1).optional(),
  })
  .strict()

// Counts only rejected current passwords (401), like the login limiters, so a
// legitimate user changing their password never spends budget.
const changePasswordLimiter = createRateLimiter({
  windowMs: LOGIN_RATE_LIMIT_WINDOW_MS,
  limit: LOGIN_ACCOUNT_RATE_LIMIT,
  keyPrefix: 'me-change-password',
  message: 'Too many attempts. Please try again later.',
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  keyGenerator: (req) => `${req.user!.tenantId}:${actorId(req)}`,
})

export const changePasswordRateLimitStore = changePasswordLimiter.store as ResettableStore

const pinSchema = z.string().regex(/^\d{4}$/, 'PIN must be exactly 4 digits')

const setPinSchema = z
  .object({
    pin: pinSchema,
    currentPin: pinSchema.optional(),
    currentPassword: z.string().min(1).optional(),
  })
  .strict()

const clearPinSchema = z
  .object({
    currentPin: pinSchema.optional(),
    currentPassword: z.string().min(1).optional(),
  })
  .strict()

// Failed PIN proofs spend the same buckets as /auth/pin-login for this target.
const pinProofRateLimit = [
  (req: Request, _res: unknown, next: () => void) => {
    setPinLimiterTarget(req, actorId(req))
    next()
  },
  pinLoginTargetRateLimit,
  pinLoginSessionRateLimit,
]

const invalidPayload = (details: unknown) => ({
  success: false,
  error: { message: 'Invalid payload', code: 'INVALID_PAYLOAD', details },
})

const notFound = {
  success: false,
  error: { message: 'User not found', code: 'NOT_FOUND' },
}

/** GET /api/me — the active profile */
meRouter.get('/', async (req, res, next) => {
  try {
    const profile = await getOwnProfile(req.user!.tenantId!, actorId(req))
    if (!profile) return res.status(404).json(notFound)
    res.json({ success: true, data: profile })
  } catch (e) {
    next(e)
  }
})

/** PATCH /api/me — change own name */
meRouter.patch('/', async (req, res, next) => {
  try {
    const parse = updateMeSchema.safeParse(req.body)
    if (!parse.success) return res.status(400).json(invalidPayload(parse.error.errors))

    const id = actorId(req)
    const result = await updateUser(req.user!.tenantId!, id, parse.data, {
      userId: id,
      role: req.user!.role,
    })
    if (!result.ok) return res.status(404).json(notFound)

    res.json({ success: true, data: result.user })
  } catch (e) {
    next(e)
  }
})

/** PUT /api/me/password — change own password */
meRouter.put('/password', changePasswordLimiter.limiter, async (req, res, next) => {
  try {
    const parse = changePasswordSchema.safeParse(req.body)
    if (!parse.success) return res.status(400).json(invalidPayload(parse.error.errors))

    const { currentPassword, newPassword, refreshToken } = parse.data
    const result = await changeOwnPassword(
      req.user!.tenantId!,
      actorId(req),
      currentPassword,
      newPassword,
      refreshToken
    )

    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') return res.status(404).json(notFound)
      if (result.reason === 'PASSWORD_NOT_AVAILABLE') {
        return res.status(409).json({
          success: false,
          error: {
            message: 'This profile has no password; it signs in with its PIN',
            code: 'PASSWORD_NOT_AVAILABLE',
          },
        })
      }
      return res.status(401).json({
        success: false,
        error: { message: 'Current password is incorrect', code: 'INVALID_CREDENTIALS' },
      })
    }

    res.json({ success: true })
  } catch (e) {
    next(e)
  }
})

function sendPinFailure(res: Response, result: Extract<OwnPinResult, { ok: false }>) {
  if (result.reason === 'NOT_FOUND') return res.status(404).json(notFound)
  if (result.reason === 'PROOF_REQUIRED') {
    return res.status(403).json({
      success: false,
      error: {
        message: 'Current PIN or password is required to change or remove the PIN',
        code: 'PIN_PROOF_REQUIRED',
      },
    })
  }
  return res.status(401).json({
    success: false,
    error: { message: 'Current PIN or password is incorrect', code: 'INVALID_CREDENTIALS' },
  })
}

/** PUT /api/me/pin — set or change own PIN */
meRouter.put('/pin', ...pinProofRateLimit, async (req, res, next) => {
  try {
    const parse = setPinSchema.safeParse(req.body)
    if (!parse.success) return res.status(400).json(invalidPayload(parse.error.errors))

    const { pin, ...proof } = parse.data
    const result = await setOwnPin(req.user!.tenantId!, actorId(req), pin, proof)
    if (!result.ok) return sendPinFailure(res, result)

    res.json({ success: true })
  } catch (e) {
    next(e)
  }
})

/** DELETE /api/me/pin — remove own PIN */
meRouter.delete('/pin', ...pinProofRateLimit, async (req, res, next) => {
  try {
    const parse = clearPinSchema.safeParse(req.body ?? {})
    if (!parse.success) return res.status(400).json(invalidPayload(parse.error.errors))

    const result = await clearOwnPin(req.user!.tenantId!, actorId(req), parse.data)
    if (!result.ok) return sendPinFailure(res, result)

    res.json({ success: true })
  } catch (e) {
    next(e)
  }
})

export { meRouter }
