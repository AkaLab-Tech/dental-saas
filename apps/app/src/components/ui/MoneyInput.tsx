import { forwardRef, type InputHTMLAttributes } from 'react'

type MoneyInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'inputMode' | 'min' | 'max' | 'step'
>

// A type="number" input lets the browser reinterpret money text ("1.500,00"
// becomes 1.5) before any code sees it, so money fields are plain text and
// parseMoneyInput owns the reading (#726).
export const MoneyInput = forwardRef<HTMLInputElement, MoneyInputProps>(
  function MoneyInput(props, ref) {
    return <input {...props} ref={ref} type="text" inputMode="decimal" autoComplete="off" />
  }
)
