import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import App from './App'
import { initI18n } from './i18n'
import './index.css'

// Images with `data-fade` surface when they are ready (index.css). The `load`/`error` events do
// not bubble up the DOM, but they can be captured: a single listener, before any image exists.
const markLoaded = (event: Event) => {
  if (event.target instanceof HTMLImageElement) event.target.setAttribute('data-loaded', '')
}
document.addEventListener('load', markLoaded, true)
document.addEventListener('error', markLoaded, true)

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 30_000 },
  },
})

// The router lives under the same base as the assets: without it, a build served at
// `/tabularium/` would treat the prefix as a route.
const basename = import.meta.env.BASE_URL.replace(/\/$/, '') || '/'

const mount = () => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter basename={basename}>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </React.StrictMode>,
  )
}

void initI18n()
  .catch(() => {})
  .finally(mount)
