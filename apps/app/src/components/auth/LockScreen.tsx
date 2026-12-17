import { useState, useRef, useEffect } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { LogOut, ArrowLeft, Lock, RefreshCw } from 'lucide-react'
import { useLockStore } from '@/stores/lock.store'
import { useAuthStore } from '@/stores/auth.store'
import { authApi } from '@/lib/api'
import type { ProfileUser } from '@/lib/api'

const ROLE_COLORS: Record<string, string> = {
  OWNER: 'bg-purple-100 text-purple-800',
  ADMIN: 'bg-blue-100 text-blue-800',
  CLINIC_ADMIN: 'bg-indigo-100 text-indigo-800',
  DOCTOR: 'bg-green-100 text-green-800',
  STAFF: 'bg-gray-100 text-gray-800',
}

const ROLE_LABELS: Record<string, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  CLINIC_ADMIN: 'Clinic Admin',
  DOCTOR: 'Doctor',
  STAFF: 'Staff',
}

// After the interceptor's refresh-and-retry, a 401 other than a bad PIN means
// the session itself is gone.
function isSessionFailure(e: unknown): boolean {
  const err = e as { response?: { status?: number; data?: { error?: { code?: string } } } }
  return err.response?.status === 401 && err.response?.data?.error?.code !== 'INVALID_CREDENTIALS'
}

function pinLoginErrorKey(e: unknown): string {
  if (isSessionFailure(e)) return 'lock.sessionExpired'
  const err = e as { response?: { status?: number; data?: { error?: { code?: string } } } }
  const status = err.response?.status
  const code = err.response?.data?.error?.code
  if (status === 401 && code === 'INVALID_CREDENTIALS') return 'lock.wrongPin'
  if (status === 429) return 'lock.tooManyAttempts'
  if (status === 400 && code === 'PIN_NOT_SET') return 'lock.pinNotConfigured'
  return 'lock.unlockError'
}

export function LockScreen() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const profiles = useLockStore((s) => s.profiles) || []
  const profilesLoading = useLockStore((s) => s.profilesLoading)
  const profilesError = useLockStore((s) => s.profilesError)
  const pinLogin = useLockStore((s) => s.pinLogin)
  const openProfile = useLockStore((s) => s.openProfile)
  const fetchProfiles = useLockStore((s) => s.fetchProfiles)
  const { user, logout, refreshToken } = useAuthStore()

  const [selectedProfile, setSelectedProfile] = useState<ProfileUser | null>(null)
  const [pin, setPin] = useState(['', '', '', ''])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [shake, setShake] = useState(false)
  const inputRefs = useRef<(HTMLInputElement | null)[]>([])

  // Always refetch on mount: any list prefetched earlier may have been
  // computed under a profile token, and hasPinSet decides whether a tap opens
  // the profile directly or shows the keypad.
  useEffect(() => {
    fetchProfiles()
  }, [fetchProfiles])

  useEffect(() => {
    if (selectedProfile) {
      setTimeout(() => inputRefs.current[0]?.focus(), 50)
    }
  }, [selectedProfile])

  const resetPinInput = () => {
    setPin(['', '', '', ''])
    setTimeout(() => inputRefs.current[0]?.focus(), 50)
  }

  const handlePinChange = (index: number, value: string) => {
    if (!/^\d*$/.test(value)) return
    const newPin = [...pin]
    newPin[index] = value.slice(-1)
    setPin(newPin)
    setError('')

    if (value && index < 3) {
      inputRefs.current[index + 1]?.focus()
    }

    // Auto-action on 4th digit
    if (value && index === 3) {
      const fullPin = newPin.join('')
      if (fullPin.length === 4) {
        handlePinComplete(fullPin)
      }
    }
  }

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !pin[index] && index > 0) {
      inputRefs.current[index - 1]?.focus()
    }
  }

  const handlePinComplete = async (fullPin: string) => {
    if (!selectedProfile || loading) return

    setLoading(true)
    try {
      await pinLogin(selectedProfile.id, fullPin)
    } catch (e: unknown) {
      const key = pinLoginErrorKey(e)
      setError(t(key))
      if (key === 'lock.wrongPin') {
        setShake(true)
        setTimeout(() => setShake(false), 500)
      }
      resetPinInput()
    } finally {
      setLoading(false)
    }
  }

  const handleBack = () => {
    setSelectedProfile(null)
    setPin(['', '', '', ''])
    setError('')
  }

  const handleLogout = async () => {
    try {
      if (refreshToken) {
        await authApi.logout(refreshToken)
      }
    } catch {
      // Ignore
    } finally {
      logout()
      navigate('/login')
    }
  }

  const handleSelectProfile = async (profile: ProfileUser) => {
    if (loading) return
    setError('')
    setPin(['', '', '', ''])

    if (profile.hasPinSet) {
      setSelectedProfile(profile)
      return
    }

    setLoading(true)
    try {
      await openProfile(profile.id)
    } catch (e: unknown) {
      const err = e as { response?: { status?: number; data?: { error?: { code?: string } } } }
      if (err.response?.status === 409 && err.response?.data?.error?.code === 'PIN_REQUIRED') {
        // The cached list was stale: the profile got a PIN meanwhile.
        fetchProfiles()
        setSelectedProfile({ ...profile, hasPinSet: true })
      } else {
        setError(isSessionFailure(e) ? t('lock.sessionExpired') : t('lock.openProfileError'))
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[100] bg-gradient-to-br from-blue-50 to-indigo-100 flex flex-col items-center justify-center p-4">
      {/* Header */}
      <div className="mb-8 text-center">
        <div className="inline-flex items-center justify-center h-16 w-16 rounded-2xl bg-blue-600 mb-4">
          <Lock className="h-8 w-8 text-white" />
        </div>
        <h1 className="text-2xl font-bold text-gray-900">
          {user?.tenant?.name || 'Alveo'}
        </h1>
        <p className="text-sm text-gray-500 mt-1">{t('lock.selectProfile')}</p>
      </div>

      {selectedProfile ? (
        /* PIN Input View */
        <div className="w-full max-w-sm">
          <button
            onClick={handleBack}
            className="flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700 mb-6"
          >
            <ArrowLeft className="h-4 w-4" />
            {t('common.back')}
          </button>

          <div className="bg-white rounded-2xl shadow-lg p-8 text-center">
            {/* Avatar */}
            <div className="flex justify-center mb-4">
              {selectedProfile.avatar ? (
                <img
                  src={selectedProfile.avatar}
                  alt={selectedProfile.firstName}
                  className="h-20 w-20 rounded-full object-cover"
                />
              ) : (
                <div className="h-20 w-20 rounded-full bg-blue-600 flex items-center justify-center">
                  <span className="text-2xl font-semibold text-white">
                    {selectedProfile.firstName[0]}
                    {selectedProfile.lastName[0]}
                  </span>
                </div>
              )}
            </div>

            <h2 className="text-lg font-semibold text-gray-900">
              {selectedProfile.firstName} {selectedProfile.lastName}
            </h2>
            <span
              className={`inline-block mt-1 px-2 py-0.5 text-xs font-medium rounded-full ${ROLE_COLORS[selectedProfile.role] || 'bg-gray-100 text-gray-800'}`}
            >
              {ROLE_LABELS[selectedProfile.role] || selectedProfile.role}
            </span>

            <p className="text-sm text-gray-500 mt-4 mb-4">{t('lock.enterPin')}</p>

            {/* PIN Inputs */}
            <div className={`flex justify-center gap-3 mb-4 ${shake ? 'animate-shake' : ''}`}>
              {pin.map((digit, i) => (
                <input
                  key={i}
                  ref={(el) => { inputRefs.current[i] = el }}
                  type="password"
                  inputMode="numeric"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handlePinChange(i, e.target.value)}
                  onKeyDown={(e) => handleKeyDown(i, e)}
                  disabled={loading}
                  className="w-14 h-14 text-center text-2xl font-bold border-2 border-gray-200 rounded-xl focus:border-blue-500 focus:ring-2 focus:ring-blue-200 outline-none transition-all disabled:opacity-50"
                />
              ))}
            </div>

            {error && (
              <p className="text-sm text-red-600 mb-2">{error}</p>
            )}

            {loading && (
              <p className="text-sm text-gray-500">{t('common.loading')}</p>
            )}

          </div>
        </div>
      ) : (
        /* Profile Grid */
        <div className="w-full max-w-4xl">
          {profilesError && (
            <div className="mb-6 mx-auto max-w-lg rounded-xl bg-amber-50 border border-amber-200 p-4 text-center">
              <p className="text-sm text-amber-700">{t('lock.profilesError')}</p>
              <button
                onClick={() => fetchProfiles()}
                disabled={profilesLoading}
                className="mt-3 inline-flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 transition-colors disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                {t('lock.retry')}
              </button>
            </div>
          )}

          {profiles.length === 0 && profilesLoading && !profilesError && (
            <p className="text-center text-sm text-gray-500">{t('common.loading')}</p>
          )}

          {error && (
            <p className="mb-4 text-center text-sm text-red-600">{error}</p>
          )}

          {loading && (
            <p className="mb-4 text-center text-sm text-gray-500">{t('common.loading')}</p>
          )}

          <div className="flex flex-wrap justify-center gap-4">
            {profiles.map((profile) => (
              <button
                key={profile.id}
                onClick={() => handleSelectProfile(profile)}
                // A retained row may carry a stale hasPinSet, which decides
                // between direct entry and the keypad, so it must not be
                // actionable until a refetch succeeds.
                disabled={profilesError || loading}
                className={`bg-white rounded-2xl shadow-md p-6 text-center w-36 ${
                  profilesError || loading
                    ? 'opacity-50 cursor-not-allowed'
                    : 'group hover:shadow-lg transition-shadow'
                }`}
              >
                {/* Avatar */}
                {profile.avatar ? (
                  <img
                    src={profile.avatar}
                    alt={profile.firstName}
                    className="h-16 w-16 rounded-full object-cover mx-auto mb-3"
                  />
                ) : (
                  <div className="h-16 w-16 rounded-full bg-blue-600 flex items-center justify-center mx-auto mb-3 group-hover:bg-blue-700 transition-colors">
                    <span className="text-xl font-semibold text-white">
                      {profile.firstName[0]}
                      {profile.lastName[0]}
                    </span>
                  </div>
                )}

                <h3 className="text-sm font-semibold text-gray-900 truncate">
                  {profile.firstName} {profile.lastName}
                </h3>
                <span
                  className={`inline-block mt-1 px-2 py-0.5 text-xs font-medium rounded-full ${ROLE_COLORS[profile.role] || 'bg-gray-100 text-gray-800'}`}
                >
                  {ROLE_LABELS[profile.role] || profile.role}
                </span>

                {!profile.hasPinSet && (
                  <p className="text-xs text-amber-500 mt-2">{t('lock.noPinShort')}</p>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Logout link */}
      <button
        onClick={handleLogout}
        className="mt-8 flex items-center gap-2 text-sm text-gray-400 hover:text-gray-600 transition-colors"
      >
        <LogOut className="h-4 w-4" />
        {t('lock.fullLogout')}
      </button>

      {/* Shake animation */}
      <style>{`
        @keyframes shake {
          0%, 100% { transform: translateX(0); }
          10%, 30%, 50%, 70%, 90% { transform: translateX(-4px); }
          20%, 40%, 60%, 80% { transform: translateX(4px); }
        }
        .animate-shake {
          animation: shake 0.5s ease-in-out;
        }
      `}</style>
    </div>
  )
}
