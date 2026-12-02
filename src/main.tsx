import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { MotionConfig } from 'motion/react'
import { BrowserRouter } from 'react-router'

import '@fontsource-variable/instrument-sans'
import '@fontsource/dm-mono/400.css'
import '@fontsource/dm-mono/500.css'
import './styles/globals.css'

import { registerSW } from 'virtual:pwa-register'
import App from './App'
import { ThemeProvider } from './lib/theme'
import { queryClient } from './lib/queryClient'
import { TooltipProvider } from './components/ui/tooltip'
import { Toaster } from './components/Toaster'
import { AccessGate } from './features/access/AccessGate'

/*
 * The installed app serves itself from its offline cache, so without this a
 * deploy only reaches it after the app is fully closed and reopened. In
 * autoUpdate mode registerSW reloads into a new version as soon as it is
 * installed; checking on every return to the foreground means a phone that
 * stays open in the background picks deploys up too.
 */
registerSW({
  immediate: true,
  onRegisteredSW(_url, registration) {
    if (!registration) return
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void registration.update()
    })
  },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        {/* "user" defers to the OS setting, so every animation below is
            automatically reduced rather than each one opting in. */}
        <MotionConfig reducedMotion="user">
          <TooltipProvider delayDuration={200}>
            <BrowserRouter>
              <App />
            </BrowserRouter>
            <Toaster />
            <AccessGate />
          </TooltipProvider>
        </MotionConfig>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
)
