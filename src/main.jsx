import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { Capacitor } from '@capacitor/core'
import '@fontsource-variable/manrope'
import './index.css'
// Catches Android's install prompt as early as possible.
import './lib/install.js'
import { watchForUpdates } from './lib/update.js'
import App from './App.jsx'
import { AuthProvider } from './state/auth.jsx'
import { ConfirmProvider } from './state/confirm.jsx'
import { SavingsProvider } from './state/savings.jsx'
import { ThemeProvider } from './state/theme.jsx'

if (Capacitor.isNativePlatform()) {
  // The native app ships its files inside it, so it needs no service worker.
  import('./native.js').then((m) => m.setupNative())
} else if (import.meta.env.PROD) {
  // No offline copy: remove the old caching service worker (sw.js) and its
  // cache from phones that still have one. The notifications helper
  // (push-sw.js, see lib/push.js) is kept: it stores nothing.
  navigator.serviceWorker?.getRegistrations()
    .then((regs) => regs.forEach((r) => {
      const script = (r.active ?? r.waiting ?? r.installing)?.scriptURL ?? ''
      if (!script.endsWith('/push-sw.js')) r.unregister()
    }))
    .catch(() => {})
  window.caches?.keys()
    // ('yehulu-push' is the notifications helper's one small note, not a copy of the app.)
    .then((names) => names.forEach((n) => { if (n !== 'yehulu-push') window.caches.delete(n) }))
    .catch(() => {})

  // New versions: reloads when you come back to the app, or offers an Update bar.
  watchForUpdates()
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <ThemeProvider>
        <AuthProvider>
          <ConfirmProvider>
            <SavingsProvider>
              <App />
            </SavingsProvider>
          </ConfirmProvider>
        </AuthProvider>
      </ThemeProvider>
    </BrowserRouter>
  </React.StrictMode>,
)
