import { useRef, type ReactNode } from 'react'
import { m } from 'motion/react'
import type { ContentBlock } from '@trident/protocol'
import { Markdown } from '../components/Markdown.js'
import { mergeTextBlocks } from '../content-segments.js'
import { isSafeLinkUrl } from '../markdown.js'
import { Avatar, type StudioAgent } from './Avatar.js'
import { jsonText, toolIcon, toolLabel, toolState, type StepsSummary, type ToolView } from './conversation-data.js'
import { agentProfiles } from './studio-data.js'

type ItemRef = (element: HTMLElement | null) => void

/**
 * Entrance for a message that just arrived (fade + rise, lightly staggered). `fresh` is its
 * position among the new arrivals, or null/undefined for everything already on screen, which
 * mounts without any animation. Captured once on mount so a later re-render cannot restart it.
 */
const useRise = (fresh: number | null | undefined) =>
  useRef({
    initial: fresh == null ? (false as const) : { opacity: 0, y: 10 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.35, ease: [0.2, 0.8, 0.2, 1] as [number, number, number, number], delay: Math.min(fresh ?? 0, 4) * 0.06 },
  }).current

/** Message content blocks: Markdown for the employee, plain text for the boss, safe links only. */
export function MessageContent({ content, markdown }: { content: ContentBlock[]; markdown: boolean }) {
  return (
    <>
      {mergeTextBlocks(content).map((segment, index) => {
        if (segment.type === 'text') {
          return markdown ? <Markdown key={index} text={segment.text} /> : <span key={index}>{segment.text}</span>
        }
        if (segment.type === 'resource_link') {
          // Only protocols known to be safe reach the browser; javascript:, file: etc. stay plain text.
          return isSafeLinkUrl(segment.uri) ? (
            <a key={index} href={segment.uri} target="_blank" rel="noreferrer">
              {segment.name}
            </a>
          ) : (
            <span key={index}>{`${segment.name}: ${segment.uri}`}</span>
          )
        }
        return <span key={index}>{`[图片 ${segment.mimeType}]`}</span>
      })}
    </>
  )
}

/** The boss's message: soft bubble on the right. */
export function UserMessage({ content, className, itemRef, fresh }: { content: ContentBlock[]; className: string; itemRef: ItemRef; fresh?: number | null }) {
  const rise = useRise(fresh)
  return (
    <m.div ref={itemRef} className={`cv-msg me ${className}`} {...rise}>
      <div className="cv-bub">
        <MessageContent content={content} markdown={false} />
      </div>
    </m.div>
  )
}

/** Left gutter of an employee-side row: the avatar, or an empty slot to keep the column aligned. */
function Gutter({ agent, avatar }: { agent: StudioAgent; avatar: boolean }) {
  return avatar ? <Avatar agent={agent} size={32} /> : <span className="cv-gutter" aria-hidden="true" />
}

/** An employee row: avatar (when it leads the run), optional name, then the body. */
export function EmployeeRow({
  agent,
  avatar,
  who,
  className,
  itemRef,
  fresh,
  children,
}: {
  agent: StudioAgent
  avatar: boolean
  who: boolean
  className?: string
  itemRef?: ItemRef
  fresh?: number | null
  children: ReactNode
}) {
  const rise = useRise(fresh)
  return (
    <m.div ref={itemRef} className={`cv-msg${className ? ` ${className}` : ''}`} {...rise}>
      <Gutter agent={agent} avatar={avatar} />
      <div className="cv-body">
        {who ? <div className="cv-who">{agentProfiles[agent].name}</div> : null}
        {children}
      </div>
    </m.div>
  )
}

/** One-line fold (tool call or thought) that opens to show its detail. */
export function FoldLine({
  agent,
  avatar,
  icon,
  label,
  trail,
  tone,
  open,
  onToggle,
  className,
  itemRef,
  fresh,
  children,
}: {
  agent: StudioAgent
  avatar: boolean
  icon: string
  label: string
  trail: ReactNode
  tone?: 'fail'
  open: boolean
  onToggle: () => void
  className: string
  itemRef: ItemRef
  fresh?: number | null
  children: ReactNode
}) {
  return (
    <EmployeeRow agent={agent} avatar={avatar} who={false} className={className} itemRef={itemRef} fresh={fresh}>
      <button type="button" className={`cv-tool${open ? ' open' : ''}${tone ? ` ${tone}` : ''}`} aria-expanded={open} onClick={onToggle}>
        <span className="cv-ic" aria-hidden="true">{icon}</span>
        <b title={label}>{label}</b>
        {trail}
        <span className="cv-chev" aria-hidden="true">›</span>
      </button>
      <div className={`cv-detail${open ? ' open' : ''}`} inert={!open}>
        <div className="cv-detail-in">{children}</div>
      </div>
    </EmployeeRow>
  )
}

/** A tool call folded to one line; input and output only show once opened. */
export function ToolLine({
  agent,
  avatar,
  tool,
  open,
  onToggle,
  className,
  itemRef,
  fresh,
}: {
  agent: StudioAgent
  avatar: boolean
  tool: ToolView
  open: boolean
  onToggle: () => void
  className: string
  itemRef: ItemRef
  fresh?: number | null
}) {
  const state = toolState(tool.status)
  const trail =
    state === 'done' ? (
      <span className="cv-st ok" aria-label="已完成">✓</span>
    ) : state === 'fail' ? (
      <span className="cv-st bad" aria-label="失败">失败</span>
    ) : (
      <span className="cv-spin" role="img" aria-label="进行中" />
    )
  return (
    <FoldLine
      agent={agent}
      avatar={avatar}
      icon={toolIcon(tool.toolKind, tool.title)}
      label={toolLabel(tool.title)}
      trail={trail}
      tone={state === 'fail' ? 'fail' : undefined}
      open={open}
      onToggle={onToggle}
      className={className}
      itemRef={itemRef}
      fresh={fresh}
    >
      {tool.hasInput ? (
        <>
          <div className="cv-cap">入参</div>
          <pre>{jsonText(tool.input)}</pre>
        </>
      ) : null}
      {tool.hasOutput ? (
        <>
          <div className="cv-cap">出参</div>
          <pre>{typeof tool.output === 'string' ? tool.output : jsonText(tool.output)}</pre>
        </>
      ) : null}
      {!tool.hasInput && !tool.hasOutput ? <div className="cv-cap">没有更多内容</div> : null}
    </FoldLine>
  )
}

/**
 * A run of tool calls and thoughts folded to one line, closed by default: a long run would
 * otherwise push the answer off screen. Opening it shows each step's own line.
 */
export function StepsGroup({
  agent,
  avatar,
  summary,
  open,
  onToggle,
  children,
}: {
  agent: StudioAgent
  avatar: boolean
  summary: StepsSummary
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  // A long run would mount every row (and format every tool's input and output) while showing one
  // line, so the rows mount on first open and then stay, which keeps the closing animation.
  const opened = useRef(false)
  if (open) opened.current = true
  const live = summary.state === 'run'
  const sub = live ? summary.latest : summary.tally
  return (
    <div className="cv-steps">
      <EmployeeRow agent={agent} avatar={avatar} who={false}>
        <button type="button" className={`cv-tool cv-steps-head${open ? ' open' : ''}`} aria-expanded={open} onClick={onToggle}>
          <span className="cv-ic" aria-hidden="true">≡</span>
          <b>{live ? `已执行 ${summary.count} 步` : `共 ${summary.count} 步`}</b>
          <span className="cv-steps-sub" title={sub}>{sub}</span>
          {summary.failed > 0 ? <span className="cv-st bad">{summary.failed} 步失败</span> : null}
          {live ? (
            <span className="cv-spin" role="img" aria-label="进行中" />
          ) : summary.failed > 0 ? null : (
            <span className="cv-st ok" aria-label="已完成">✓</span>
          )}
          <span className="cv-chev" aria-hidden="true">›</span>
        </button>
      </EmployeeRow>
      <div className={`cv-steps-body${open ? ' open' : ''}`} inert={!open}>
        <div className="cv-steps-in">
          <div className="cv-steps-list">{opened.current ? children : null}</div>
        </div>
      </div>
    </div>
  )
}

/** Thinking, folded to one line by default. */
export function ThoughtLine({
  agent,
  avatar,
  text,
  live,
  open,
  onToggle,
  className,
  itemRef,
  fresh,
}: {
  agent: StudioAgent
  avatar: boolean
  text: string
  live: boolean
  open: boolean
  onToggle: () => void
  className: string
  itemRef: ItemRef
  fresh?: number | null
}) {
  return (
    <FoldLine
      agent={agent}
      avatar={avatar}
      icon="…"
      label={live ? '思考中…' : '思考过程'}
      trail={live ? <span className="cv-spin" role="img" aria-label="进行中" /> : null}
      open={open}
      onToggle={onToggle}
      className={className}
      itemRef={itemRef}
      fresh={fresh}
    >
      <div className="cv-thought">{text}</div>
    </FoldLine>
  )
}

/** Restrained notice bar: one human sentence and, when it helps, a capsule button. */
export function Note({
  agent,
  avatar,
  className,
  role,
  children,
  actions,
  itemRef,
}: {
  agent: StudioAgent
  avatar: boolean
  className?: string
  role?: 'alert' | 'status'
  children: ReactNode
  actions?: ReactNode
  itemRef?: ItemRef
}) {
  return (
    <EmployeeRow agent={agent} avatar={avatar} who={false} itemRef={itemRef}>
      <div className={`cv-note${className ? ` ${className}` : ''}`} role={role ?? 'status'}>
        <span className="cv-note-text">{children}</span>
        {actions ? <span className="cv-note-act">{actions}</span> : null}
      </div>
    </EmployeeRow>
  )
}

/** The three bouncing dots while the employee is working and nothing has streamed yet. */
export function Typing({ agent }: { agent: StudioAgent }) {
  return (
    <EmployeeRow agent={agent} avatar={false} who={false}>
      <span className="cv-typing" role="img" aria-label="正在输入">
        <i />
        <i />
        <i />
      </span>
    </EmployeeRow>
  )
}
