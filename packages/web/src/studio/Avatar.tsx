import { useId, useState, type CSSProperties } from 'react'
import { portraitImgAttrs } from './avatar-img.js'
import claudeUrl from './assets/claude.png'
import codexUrl from './assets/codex.png'
import deepseekUrl from './assets/deepseek.png'
import geminiUrl from './assets/gemini.png'
import glmUrl from './assets/glm.png'

/** The employees the studio talks to. */
export type StudioAgent = 'claude' | 'codex' | 'dsh' | 'glm' | 'gemini' | 'agy'
/** Presence dot: working, waiting on the boss, off duty, idle and ready, or broken. */
export type AvatarStatus = 'busy' | 'wait' | 'off' | 'idle' | 'err'

// Pixel crab / blue robot come straight from docs/design/studio.html (ART); keep them in sync.
const crab = (
  <svg viewBox="0 0 24 20" shapeRendering="crispEdges" aria-hidden="true">
    <g fill="#d97757">
      <rect x="4" y="4" width="16" height="10" />
      <rect x="1" y="7" width="3" height="4" />
      <rect x="20" y="7" width="3" height="4" />
      <rect x="6" y="14" width="2" height="3" />
      <rect x="9" y="14" width="2" height="3" />
      <rect x="13" y="14" width="2" height="3" />
      <rect x="16" y="14" width="2" height="3" />
    </g>
    <g fill="#2b1a14">
      <rect x="8" y="7" width="2" height="3" />
      <rect x="14" y="7" width="2" height="3" />
    </g>
  </svg>
)

const robot = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <line x1="12" y1="2.5" x2="12" y2="5.5" stroke="#3b78e0" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="12" cy="2.3" r="1.4" fill="#3b78e0" />
    <rect x="3" y="9.5" width="2.2" height="4.5" rx="1.1" fill="#3b78e0" />
    <rect x="18.8" y="9.5" width="2.2" height="4.5" rx="1.1" fill="#3b78e0" />
    <rect x="5" y="5.5" width="14" height="12" rx="4.2" fill="#4a8cf5" />
    <rect x="7" y="8" width="10" height="6.5" rx="2.4" fill="#eaf2ff" />
    <circle cx="10" cy="11.2" r="1.25" fill="#1d3f8f" />
    <circle cx="14" cy="11.2" r="1.25" fill="#1d3f8f" />
    <rect x="8.5" y="18.3" width="7" height="3" rx="1.5" fill="#3b78e0" />
  </svg>
)

// Gemini's fallback if its portrait fails to load: a soft four-point sparkle, muted so it sits with the pastel orbs.
// Each instance gets its own gradient id; a shared one would let one avatar's fill point at another's definition.
function Sparkle() {
  const gradient = `gemini-sparkle-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5b8def" />
          <stop offset="1" stopColor="#9b7fd6" />
        </linearGradient>
      </defs>
      <path
        d="M12 2.5C12.7 7.6 16.4 11.3 21.5 12C16.4 12.7 12.7 16.4 12 21.5C11.3 16.4 7.6 12.7 2.5 12C7.6 11.3 11.3 7.6 12 2.5Z"
        fill={`url(#${gradient})`}
      />
    </svg>
  )
}

const names: Record<StudioAgent, string> = { claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek', glm: 'GLM', gemini: 'Gemini', agy: 'Antigravity' }

// Bundled portraits for everyone. The drawn crab/robot remain only as the fallback if a portrait fails, and the crab inside the effort slider.
const portraits: Partial<Record<StudioAgent, string>> = { claude: claudeUrl, codex: codexUrl, dsh: deepseekUrl, glm: glmUrl, gemini: geminiUrl, agy: geminiUrl }

/**
 * Round employee avatar with optional presence dot. DeepSeek uses its bundled portrait; `imageSrc`
 * overrides any built-in art. A portrait that fails to load falls back to the lettered placeholder
 * instead of showing a broken-image icon.
 */
export function Avatar({
  agent,
  size = 38,
  status,
  imageSrc,
}: {
  agent: StudioAgent
  size?: number
  status?: AvatarStatus
  imageSrc?: string
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const style = { width: size, height: size, fontSize: Math.round(size * 0.34) } as CSSProperties
  const dot = status ? <span className={`dot ${status}`} /> : null
  const label = names[agent]
  const src = imageSrc ?? portraits[agent]
  if (src && src !== failedSrc) {
    return (
      <span className="orb art" style={style} data-agent={agent}>
        <img className="full" src={src} alt={label} {...portraitImgAttrs} onError={() => setFailedSrc(src)} />
        {dot}
      </span>
    )
  }
  if (agent === 'dsh' || agent === 'glm') {
    // Only reached when the portrait could not be loaded: soft sphere with the initial.
    return (
      <span className="orb" style={style} data-agent={agent} role="img" aria-label={label}>
        {agent === 'dsh' ? 'D' : 'G'}
        {dot}
      </span>
    )
  }
  return (
    <span className="orb art" style={style} data-agent={agent} role="img" aria-label={label}>
      {agent === 'claude' ? crab : (agent === 'gemini' || agent === 'agy') ? <Sparkle /> : robot}
      {dot}
    </span>
  )
}
