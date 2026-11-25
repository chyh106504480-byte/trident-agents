import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Studio } from './studio/Studio.js'
import { StudioBoundary } from './studio/StudioBoundary.js'

// The desktop shell opens the same page with ?desktop=1. Marking the document
// before the first paint lets studio.css reserve room for the macOS traffic
// lights and declare the drag region, without the browser build changing at all.
try {
  if (new URLSearchParams(location.search).get('desktop') === '1') {
    document.documentElement.dataset.desktop = '1'
  }
} catch {
  // A malformed query string is not a reason to fail to boot.
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StudioBoundary>
      <Studio />
    </StudioBoundary>
  </StrictMode>,
)
