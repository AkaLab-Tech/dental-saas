import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { setUserPin } from '@/lib/users-api'

interface ChangeUserPinDialogProps {
  userId: string
  name: string
  onClose: () => void
  onSaved: () => void
}

const PIN_RE = /^\d{4}$/

export function ChangeUserPinDialog({ userId, name, onClose, onSaved }: ChangeUserPinDialogProps) {
  const { t } = useTranslation()
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!PIN_RE.test(pin)) {
      setError(t('myProfile.pinInvalid'))
      return
    }
    setIsSaving(true)
    setError(null)
    try {
      await setUserPin(userId, pin)
      onSaved()
    } catch {
      setError(t('myProfile.genericError'))
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto">
      <div className="fixed inset-0 bg-black/50" onClick={isSaving ? undefined : onClose} aria-hidden="true" />
      <div className="flex min-h-full items-center justify-center p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="change-pin-title"
          className="relative w-full max-w-sm bg-white rounded-xl shadow-xl p-6"
        >
          <h2 id="change-pin-title" className="text-lg font-semibold text-gray-900 mb-2">
            {t('users.changePinTitle', { name })}
          </h2>
          <p className="text-sm text-gray-600 mb-4">{t('users.changePinHelp', { name })}</p>

          {error && (
            <div role="alert" className="bg-red-50 border border-red-200 rounded-lg p-3 mb-4 text-sm text-red-700">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="change-pin-input" className="block text-sm font-medium text-gray-700 mb-1">
                {t('myProfile.newPin')}
              </label>
              <input
                id="change-pin-input"
                type="text"
                inputMode="numeric"
                maxLength={4}
                autoComplete="off"
                autoFocus
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              />
            </div>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                disabled={isSaving}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={isSaving}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                {isSaving && <Loader2 className="h-4 w-4 animate-spin" />}
                {t('myProfile.savePin')}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
