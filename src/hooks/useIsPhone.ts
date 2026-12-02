import { useEffect, useState } from 'react'

/** Below Tailwind's `sm` breakpoint, where forms switch to their phone layouts. */
const QUERY = '(max-width: 639px)'

export function useIsPhone(): boolean {
  const [phone, setPhone] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(QUERY).matches,
  )

  useEffect(() => {
    const media = window.matchMedia(QUERY)
    const onChange = () => setPhone(media.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  return phone
}
