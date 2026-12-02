import { useEffect, useRef } from 'react'

/*
 * Gives an open sheet its own history entry, so the phone's back gesture
 * closes the sheet instead of navigating the page underneath it. Closing it
 * any other way pops that entry again, leaving history as it was.
 *
 * A popstate that still lands on a sheet entry is ignored: StrictMode runs the
 * effect twice in development, and the first run's `back()` arrives after the
 * second run has pushed again.
 */
export function useBackToClose(open: boolean, close: () => void) {
  const closeRef = useRef(close)
  useEffect(() => {
    closeRef.current = close
  })

  useEffect(() => {
    if (!open) return
    window.history.pushState({ ...window.history.state, ledgrSheet: true }, '')
    let popped = false
    const onPop = (event: PopStateEvent) => {
      if (event.state?.ledgrSheet) return
      popped = true
      closeRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      // A link followed from inside the sheet has already replaced its entry.
      if (!popped && window.history.state?.ledgrSheet) window.history.back()
    }
  }, [open])
}
