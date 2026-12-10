import { useEffect, useMemo, useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Loader2 } from 'lucide-react'
import { AxiosError } from 'axios'
import { useAuthStore } from '@/stores/auth.store'
import { useLockStore } from '@/stores/lock.store'
import {
  getMe,
  updateMyName,
  changeMyPassword,
  setMyPin,
  removeMyPin,
  type MyProfile,
} from '@/lib/me-api'

const inputClass =
  'w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none'
const buttonClass =
  'px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors'
const PIN_RE = /^\d{4}$/

function errorCode(err: unknown): string | undefined {
  return err instanceof AxiosError ? err.response?.data?.error?.code : undefined
}

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-sm font-medium text-gray-700 mb-1">{label}</span>
      {children}
      {error && <span className="block text-sm text-red-600 mt-1">{error}</span>}
    </label>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-white rounded-xl border border-gray-200 p-6 space-y-4">
      <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
      {children}
    </section>
  )
}

function Feedback({ ok, error }: { ok?: string | null; error?: string | null }) {
  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>
  if (ok) return <p role="status" className="text-sm text-green-600">{ok}</p>
  return null
}

const createNameSchema = (t: TFunction) =>
  z.object({
    firstName: z.string().trim().min(1, t('myProfile.required')),
    lastName: z.string().trim().min(1, t('myProfile.required')),
  })

const createPasswordSchema = (t: TFunction) =>
  z
    .object({
      currentPassword: z.string().min(1, t('myProfile.required')),
      newPassword: z
        .string()
        .min(8, t('myProfile.passwordMin'))
        .regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w\s]).+$/, t('myProfile.passwordComplexity')),
      confirmPassword: z.string(),
    })
    .refine((d) => d.newPassword === d.confirmPassword, {
      message: t('myProfile.passwordMismatch'),
      path: ['confirmPassword'],
    })

const createPinSchema = (t: TFunction) =>
  z
    .object({
      proof: z.string().optional(),
      pin: z.string().regex(PIN_RE, t('myProfile.pinInvalid')),
      confirmPin: z.string(),
    })
    .refine((d) => d.pin === d.confirmPin, {
      message: t('myProfile.pinMismatch'),
      path: ['confirmPin'],
    })

type Status = { ok?: string | null; error?: string | null }

function NameSection({ me, onSaved }: { me: MyProfile; onSaved: (n: { firstName: string; lastName: string }) => void }) {
  const { t } = useTranslation()
  const schema = useMemo(() => createNameSchema(t), [t])
  const [status, setStatus] = useState<Status>({})
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm({
    resolver: zodResolver(schema),
    defaultValues: { firstName: me.firstName, lastName: me.lastName },
  })

  const onSubmit = handleSubmit(async (values) => {
    setStatus({})
    try {
      await updateMyName(values)
      onSaved(values)
      setStatus({ ok: t('myProfile.nameSaved') })
    } catch {
      setStatus({ error: t('myProfile.genericError') })
    }
  })

  return (
    <Section title={t('myProfile.nameSection')}>
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        <Field label={t('myProfile.firstName')} error={errors.firstName?.message}>
          <input {...register('firstName')} className={inputClass} />
        </Field>
        <Field label={t('myProfile.lastName')} error={errors.lastName?.message}>
          <input {...register('lastName')} className={inputClass} />
        </Field>
        <Feedback {...status} />
        <button type="submit" disabled={isSubmitting} className={buttonClass}>
          {t('myProfile.saveName')}
        </button>
      </form>
    </Section>
  )
}

function PasswordSection() {
  const { t } = useTranslation()
  const schema = useMemo(() => createPasswordSchema(t), [t])
  const [status, setStatus] = useState<Status>({})
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm({ resolver: zodResolver(schema) })

  const onSubmit = handleSubmit(async ({ currentPassword, newPassword }) => {
    setStatus({})
    try {
      // The server cannot tell which refresh token is this session's, so it
      // gets ours to spare; every other session of the user is revoked.
      const refreshToken = useAuthStore.getState().refreshToken ?? undefined
      await changeMyPassword({ currentPassword, newPassword, refreshToken })
      reset()
      setStatus({ ok: t('myProfile.passwordSaved') })
    } catch (err) {
      const code = errorCode(err)
      setStatus({
        error:
          code === 'INVALID_CREDENTIALS'
            ? t('myProfile.wrongCurrentPassword')
            : code === 'INVALID_PAYLOAD'
              ? t('myProfile.weakPassword')
              : t('myProfile.genericError'),
      })
    }
  })

  return (
    <Section title={t('myProfile.passwordSection')}>
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        <Field label={t('myProfile.currentPassword')} error={errors.currentPassword?.message}>
          <input type="password" autoComplete="current-password" {...register('currentPassword')} className={inputClass} />
        </Field>
        <Field label={t('myProfile.newPassword')} error={errors.newPassword?.message}>
          <input type="password" autoComplete="new-password" {...register('newPassword')} className={inputClass} />
        </Field>
        <Field label={t('myProfile.confirmPassword')} error={errors.confirmPassword?.message}>
          <input type="password" autoComplete="new-password" {...register('confirmPassword')} className={inputClass} />
        </Field>
        <Feedback {...status} />
        <button type="submit" disabled={isSubmitting} className={buttonClass}>
          {t('myProfile.savePassword')}
        </button>
      </form>
    </Section>
  )
}

function PinSection({ me, onChanged }: { me: MyProfile; onChanged: (hasPinSet: boolean) => void }) {
  const { t } = useTranslation()
  const schema = useMemo(() => createPinSchema(t), [t])
  const [status, setStatus] = useState<Status>({})
  const [useAccountPassword, setUseAccountPassword] = useState(false)
  const {
    register,
    handleSubmit,
    getValues,
    reset,
    setError,
    formState: { errors, isSubmitting },
  } = useForm({ resolver: zodResolver(schema) })

  const proofFor = (): { currentPin?: string; currentPassword?: string } | null => {
    if (!me.hasPinSet) return {}
    const proof = getValues('proof')
    if (!proof || (!useAccountPassword && !PIN_RE.test(proof))) {
      setError('proof', { message: t(proof ? 'myProfile.pinInvalid' : 'myProfile.proofRequired') })
      return null
    }
    return useAccountPassword ? { currentPassword: proof } : { currentPin: proof }
  }

  const run = async (action: (proof: object) => Promise<void>, done: boolean, okKey: string) => {
    const proof = proofFor()
    if (!proof) return
    setStatus({})
    try {
      await action(proof)
      reset()
      onChanged(done)
      setStatus({ ok: t(okKey) })
    } catch (err) {
      const code = errorCode(err)
      setStatus({
        error:
          code === 'INVALID_CREDENTIALS'
            ? t('myProfile.wrongProof')
            : code === 'PIN_PROOF_REQUIRED'
              ? t('myProfile.proofRequired')
              : t('myProfile.genericError'),
      })
    }
  }

  const onSave = handleSubmit(({ pin }) => run((proof) => setMyPin({ pin, ...proof }), true, 'myProfile.pinSaved'))
  const onRemove = () => run((proof) => removeMyPin(proof), false, 'myProfile.pinRemoved')

  return (
    <Section title={t('myProfile.pinSection')}>
      <p className="text-sm text-gray-500">{me.hasPinSet ? t('myProfile.pinSet') : t('myProfile.pinNotSet')}</p>
      <form onSubmit={onSave} className="space-y-4" noValidate>
        {me.hasPinSet && (
          <>
            <Field
              label={useAccountPassword ? t('myProfile.currentPassword') : t('myProfile.currentPin')}
              error={errors.proof?.message}
            >
              <input
                key={String(useAccountPassword)}
                type="password"
                inputMode={useAccountPassword ? undefined : 'numeric'}
                maxLength={useAccountPassword ? undefined : 4}
                autoComplete="off"
                {...register('proof')}
                className={inputClass}
              />
            </Field>
            {me.canChangePassword && (
              <button
                type="button"
                onClick={() => setUseAccountPassword((v) => !v)}
                className="text-sm text-blue-600 hover:text-blue-800"
              >
                {useAccountPassword ? t('myProfile.usePin') : t('myProfile.usePassword')}
              </button>
            )}
          </>
        )}
        <Field label={t('myProfile.newPin')} error={errors.pin?.message}>
          <input type="password" inputMode="numeric" maxLength={4} autoComplete="off" {...register('pin')} className={inputClass} />
        </Field>
        <Field label={t('myProfile.confirmPin')} error={errors.confirmPin?.message}>
          <input type="password" inputMode="numeric" maxLength={4} autoComplete="off" {...register('confirmPin')} className={inputClass} />
        </Field>
        <Feedback {...status} />
        <div className="flex gap-3">
          <button type="submit" disabled={isSubmitting} className={buttonClass}>
            {t('myProfile.savePin')}
          </button>
          {me.hasPinSet && (
            <button
              type="button"
              onClick={onRemove}
              disabled={isSubmitting}
              className="px-4 py-2 border border-red-300 text-red-700 rounded-lg hover:bg-red-50 disabled:opacity-50"
            >
              {t('myProfile.removePin')}
            </button>
          )}
        </div>
      </form>
    </Section>
  )
}

export default function ProfilePage() {
  const { t } = useTranslation()
  const [me, setMe] = useState<MyProfile | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    getMe().then(setMe, () => setLoadFailed(true))
  }, [])

  // Mirror the change into every cache that shows this profile, so the sidebar
  // footer and the lock screen update without a reload.
  const mirror = (patch: { firstName?: string; lastName?: string; hasPinSet?: boolean }) => {
    if (!me) return
    setMe({ ...me, ...patch })
    useLockStore.getState().updateProfile(me.id, patch)
    const { user, setUser } = useAuthStore.getState()
    if (user?.id === me.id) setUser({ ...user, ...patch })
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">{t('myProfile.title')}</h1>
        <p className="text-gray-500">{t('myProfile.subtitle')}</p>
      </div>
      {loadFailed && <p role="alert" className="text-red-600">{t('myProfile.loadError')}</p>}
      {!me && !loadFailed && <Loader2 className="h-6 w-6 animate-spin text-blue-600" />}
      {me && (
        <>
          <NameSection me={me} onSaved={mirror} />
          {me.canChangePassword && <PasswordSection />}
          <PinSection me={me} onChanged={(hasPinSet) => mirror({ hasPinSet })} />
        </>
      )}
    </div>
  )
}
