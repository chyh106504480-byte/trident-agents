import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { Avatar } from './Avatar.js'
import { desktopGroupPreview, type DesktopGroup } from './claude-native.js'
import { readOpenFolds, relativeTime, writeOpenFolds } from './studio-data.js'
import type { RosterAgent, RosterSession } from './studio-data.js'

/** The 「桌面版对话」 fold under Claude: the machine's Claude Code conversations Trident has no session for. */
export type DesktopFold = {
  groups: DesktopGroup[]
  /** The conversation open in the main pane, if any. */
  selectedId: string | null
  error: string | null
  now: number
  onSelect: (nativeId: string) => void
  /** Called when the fold is opened, so the list can be refreshed. */
  onExpand: () => void
}

/** Fold-state key of the desktop list, kept with the 「其他会话」 folds. */
const desktopFoldKey = 'claude:desktop'

/**
 * Inline title editor shared by the roster rows and the conversation title.
 * Enter commits, Esc cancels, an empty or unchanged name never reaches the hub,
 * and a failed save keeps the input open so nothing typed is lost.
 */
export function InlineName({
  value,
  onSave,
  onDone,
  className,
}: {
  value: string
  onSave: (next: string) => Promise<void>
  onDone: () => void
  className?: string
}) {
  const [text, setText] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  // Esc unmounts a focused input, which can still fire blur; that blur must not save the abandoned text.
  const finished = useRef(false)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const commit = async (): Promise<void> => {
    if (finished.current) return
    const next = text.trim()
    if (next === '' || next === value.trim()) {
      finished.current = true
      onDone()
      return
    }
    try {
      await onSave(next)
      finished.current = true
      onDone()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <span className={`inline-name${className ? ` ${className}` : ''}`}>
      <input
        ref={inputRef}
        value={text}
        aria-label="会话名称"
        aria-invalid={error !== null}
        onChange={(e) => {
          setText(e.target.value)
          setError(null)
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            void commit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            finished.current = true
            onDone()
          }
        }}
        onBlur={() => void commit()}
      />
      {error ? <small className="err" role="alert">{error}</small> : null}
    </span>
  )
}

type MenuState = { id: string; top: number; left: number } | null

/** Left column: the three employees, each expandable into their conversations. */
export function Roster({
  agents,
  selectedId,
  creatingFor,
  onSelect,
  onNew,
  onRename,
  onClose,
  desktop,
}: {
  agents: RosterAgent[]
  selectedId: string | null
  creatingFor: string | null
  onSelect: (id: string) => void
  onNew: (agentId: RosterAgent['id']) => void
  onRename: (id: string, title: string) => Promise<void>
  onClose: (id: string) => Promise<void>
  desktop?: DesktopFold
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  // Each employee's 「其他会话」 starts folded; whatever the viewer leaves open stays open across reloads.
  const [othersOpen, setOthersOpen] = useState<Record<string, boolean>>(() => readOpenFolds())
  const [menu, setMenu] = useState<MenuState>(null)
  const [confirming, setConfirming] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [closeError, setCloseError] = useState<string | null>(null)
  /** Projects in the desktop fold showing all their conversations rather than the newest few. */
  const [groupsOpen, setGroupsOpen] = useState<Record<string, boolean>>({})
  const desktopSelected = desktop?.selectedId ?? null

  // Whoever owns the current conversation stays expanded, e.g. after a reload restores the selection,
  // and so does the folded list when that conversation lives in it.
  const owner = agents.find((a) => [...a.sessions, ...a.others].some((s) => s.id === selectedId))?.id
  const selectedFolded = agents.some((a) => a.others.some((s) => s.id === selectedId))
  useLayoutEffect(() => {
    if (owner) setOpen((cur) => (cur[owner] ? cur : { ...cur, [owner]: true }))
    if (owner && selectedFolded) setOthersOpen((cur) => (cur[owner] ? cur : { ...cur, [owner]: true }))
  }, [owner, selectedFolded, selectedId])

  useEffect(() => {
    writeOpenFolds(othersOpen)
  }, [othersOpen])

  // A desktop conversation open in the main pane keeps Claude and the desktop fold expanded.
  useLayoutEffect(() => {
    if (!desktopSelected) return
    setOpen((cur) => (cur.claude ? cur : { ...cur, claude: true }))
    setOthersOpen((cur) => (cur[desktopFoldKey] ? cur : { ...cur, [desktopFoldKey]: true }))
  }, [desktopSelected])

  useEffect(() => {
    if (!menu) return
    const dismiss = (e: Event): void => {
      if (e.target instanceof Element && e.target.closest('[data-roster-menu]')) return
      setMenu(null)
      setConfirming(false)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        const id = menu.id
        setMenu(null)
        setConfirming(false)
        // Back to the row's ⋯ button so keyboard focus is not lost.
        document.querySelector<HTMLElement>(`[data-more="${CSS.escape(id)}"]`)?.focus()
      }
    }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('keydown', key)
    }
  }, [menu])

  // A session that vanishes while its menu or editor is open must not leave them dangling.
  useEffect(() => {
    const ids = new Set(agents.flatMap((a) => [...a.sessions, ...a.others].map((s) => s.id)))
    setMenu((m) => (m && !ids.has(m.id) ? null : m))
    setEditingId((id) => (id && !ids.has(id) ? null : id))
  }, [agents])

  // Entering the menu puts focus on its first item (Esc brings it back, see the key handler above).
  useEffect(() => {
    if (menu) document.querySelector<HTMLElement>('.pop[data-roster-menu] [role="menuitem"]')?.focus()
  }, [menu?.id])

  const openMenu = (id: string, el: HTMLElement): void => {
    if (menu?.id === id) {
      setMenu(null)
      setConfirming(false)
      return
    }
    const r = el.getBoundingClientRect()
    setConfirming(false)
    setCloseError(null)
    setMenu({ id, top: r.bottom + 4, left: Math.max(8, r.right - 150) })
  }

  const menuStyle: CSSProperties | undefined = menu ? { top: menu.top, left: menu.left } : undefined

  const renderRow = (s: RosterSession) => (
    <m.div
      key={s.id}
      // position only: the parent's height is itself transitioning, and scaling rows would smear text
      layout="position"
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.2, ease: [0.3, 0.8, 0.3, 1] }}
      className={`sess-wrap${menu?.id === s.id ? ' menu-open' : ''}`}
    >
      {editingId === s.id ? (
        <div className="sess on editing">
          <InlineName
            value={s.name}
            onSave={(next) => onRename(s.id, next)}
            onDone={() => setEditingId(null)}
          />
        </div>
      ) : (
        <>
          <button
            type="button"
            className={`sess${s.id === selectedId ? ' on' : ''}`}
            aria-current={s.id === selectedId ? 'true' : undefined}
            onClick={() => onSelect(s.id)}
          >
            {s.id === selectedId ? (
              <m.span layoutId="sess-pill" className="sess-pill" transition={{ type: 'spring', stiffness: 520, damping: 40 }} />
            ) : null}
            {s.running ? <span className="live" aria-label="进行中" /> : null}
            <span className="n" title={s.name}>{s.name}</span>
            {s.unread && s.id !== selectedId ? <span className="unread" aria-label="有新回复" /> : null}
            <span className="t">{s.time}</span>
          </button>
          <button
            type="button"
            className="more"
            aria-label={`${s.name} 的更多操作`}
            aria-haspopup="menu"
            aria-expanded={menu?.id === s.id}
            data-roster-menu
            data-more={s.id}
            onClick={(e) => openMenu(s.id, e.currentTarget)}
          >
            ⋯
          </button>
        </>
      )}
    </m.div>
  )

  const renderDesktop = (fold: DesktopFold) => {
    const count = fold.groups.reduce((n, g) => n + g.rows.length, 0)
    if (count === 0 && !fold.error) return null
    const isOpen = othersOpen[desktopFoldKey] === true
    return (
      <div className={`others${isOpen ? ' open' : ''}`}>
        <button
          type="button"
          className="sess others-head"
          aria-expanded={isOpen}
          title="这台电脑上 Claude Code（桌面版或命令行）的对话。Trident 已经接着聊的不在这里，在上面的会话里。"
          onClick={() => {
            if (!isOpen) fold.onExpand()
            setOthersOpen((cur) => ({ ...cur, [desktopFoldKey]: !isOpen }))
          }}
        >
          <span className="chev" aria-hidden="true">›</span>
          <span className="n">桌面版对话</span>
          <span className="t">{count}</span>
        </button>
        <div className="others-list" inert={!isOpen}>
          <div role="group" aria-label="Claude 桌面版对话">
            {isOpen && fold.error ? <div className="roster-err" role="alert">{fold.error}</div> : null}
            {isOpen
              ? fold.groups.map((g) => {
                  const all = groupsOpen[g.key] === true
                  const rows = all ? g.rows : g.rows.slice(0, desktopGroupPreview)
                  return (
                    <div key={g.key} role="group" aria-label={g.name}>
                      <div className="desk-group" title={g.root ?? undefined}>
                        <span>{g.name}</span>
                        <span>{g.rows.length}</span>
                      </div>
                      {rows.map((r) => (
                        <button
                          key={r.nativeId}
                          type="button"
                          className={`sess${r.nativeId === fold.selectedId ? ' on' : ''}`}
                          aria-current={r.nativeId === fold.selectedId ? 'true' : undefined}
                          title={r.holder ? `${r.title}（${r.holder}）` : r.title}
                          onClick={() => fold.onSelect(r.nativeId)}
                        >
                          {r.holder ? <span className="held" aria-label={r.holder} /> : null}
                          <span className="n">{r.title}</span>
                          <span className="t">{relativeTime(fold.now, r.updatedAt)}</span>
                        </button>
                      ))}
                      {g.rows.length > desktopGroupPreview ? (
                        <button
                          type="button"
                          className="sess desk-more"
                          onClick={() => setGroupsOpen((cur) => ({ ...cur, [g.key]: !all }))}
                        >
                          <span className="n">{all ? '收起' : `还有 ${g.rows.length - desktopGroupPreview} 条`}</span>
                        </button>
                      ) : null}
                    </div>
                  )
                })
              : null}
          </div>
        </div>
      </div>
    )
  }

  return (
    <nav className="roster" aria-label="员工与会话">
      {agents.map((a) => {
        const isOpen = open[a.id] === true
        return (
          <div key={a.id} className={`emp${isOpen ? ' open' : ''}`}>
            <button
              type="button"
              className="emp-head"
              aria-expanded={isOpen}
              onClick={() => setOpen((cur) => ({ ...cur, [a.id]: !isOpen }))}
            >
              <Avatar agent={a.id} status={a.status} />
              <span className="em">
                <b>
                  {a.name}
                  <small>{a.role}</small>
                </b>
                <i title={a.state}>{a.state}</i>
              </span>
            </button>
            {/* A sibling, not a child: a button inside a button is invalid HTML and breaks keyboard use. */}
            <button
              type="button"
              className="emp-add"
              aria-label={`和 ${a.name} 开一个新话题`}
              title={`和 ${a.name} 开一个新话题`}
              disabled={creatingFor !== null}
              onClick={() => onNew(a.id)}
            >
              ＋
            </button>
            <div className="sessions" inert={!isOpen}>
              <div role="group" aria-label={`${a.name} 的会话`}>
                <AnimatePresence initial={false}>
                {a.sessions.map(renderRow)}
                </AnimatePresence>
                <button
                  type="button"
                  className="sess new"
                  disabled={creatingFor !== null}
                  onClick={() => onNew(a.id)}
                >
                  <span className="n">{creatingFor === a.id ? '正在新建…' : '＋ 新话题'}</span>
                </button>
                {a.others.length > 0 ? (
                  <div className={`others${othersOpen[a.id] ? ' open' : ''}`}>
                    <button
                      type="button"
                      className="sess others-head"
                      aria-expanded={othersOpen[a.id] === true}
                      title="员工之间互相开的会话，以及记录开启人之前的旧会话。你在这里开的会话不会收进来。"
                      onClick={() => setOthersOpen((cur) => ({ ...cur, [a.id]: !cur[a.id] }))}
                    >
                      <span className="chev" aria-hidden="true">›</span>
                      <span className="n">其他会话</span>
                      {a.others.some((s) => s.running) ? <span className="live" aria-label="其中有进行中的会话" /> : null}
                      {a.others.some((s) => s.unread && s.id !== selectedId) ? <span className="unread" aria-label="其中有新回复" /> : null}
                      <span className="t">{a.others.length}</span>
                    </button>
                    <div className="others-list" inert={othersOpen[a.id] !== true}>
                      <div role="group" aria-label={`${a.name} 的其他会话`}>
                        <AnimatePresence initial={false}>
                          {othersOpen[a.id] ? a.others.map(renderRow) : null}
                        </AnimatePresence>
                      </div>
                    </div>
                  </div>
                ) : null}
                {a.id === 'claude' && desktop ? renderDesktop(desktop) : null}
              </div>
            </div>
          </div>
        )
      })}
      {closeError ? <div className="roster-err" role="alert">{closeError}</div> : null}
      <AnimatePresence>
      {menu ? (
        <m.div
          className="pop show fixed"
          role="menu"
          data-roster-menu
          style={menuStyle}
          initial={{ opacity: 0, scale: 0.96, y: -4 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96, y: -4 }}
          transition={{ duration: 0.15 }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setEditingId(menu.id)
              setMenu(null)
            }}
          >
            改名
          </button>
          <button
            type="button"
            role="menuitem"
            className={confirming ? 'danger' : undefined}
            onClick={() => {
              if (!confirming) {
                setConfirming(true)
                return
              }
              const id = menu.id
              setMenu(null)
              setConfirming(false)
              onClose(id).catch((cause: unknown) =>
                setCloseError(`关闭失败：${cause instanceof Error ? cause.message : String(cause)}`),
              )
            }}
          >
            {confirming ? '再点一次确认关闭' : '关闭'}
          </button>
        </m.div>
      ) : null}
      </AnimatePresence>
    </nav>
  )
}

/**
 * The prominent 「＋ 新对话」 button: asks who to talk to, then starts a topic with them. A picker
 * rather than a dozen per-employee buttons keeps the top of the rail to one obvious door.
 */
export function NewChat({
  agents,
  creatingFor,
  onNew,
}: {
  agents: RosterAgent[]
  creatingFor: string | null
  onNew: (agentId: RosterAgent['id']) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const busy = creatingFor !== null

  useEffect(() => {
    if (!open) return
    const items = (): HTMLElement[] => Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    items()[0]?.focus()
    const dismiss = (e: Event): void => {
      if (e.target instanceof Element && rootRef.current?.contains(e.target)) return
      setOpen(false)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const list = items()
        if (list.length === 0) return
        e.preventDefault()
        const at = list.indexOf(document.activeElement as HTMLElement)
        const step = e.key === 'ArrowDown' ? 1 : -1
        list[(at + step + list.length) % list.length].focus()
      }
    }
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  return (
    <div className="nc" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="nc-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
      >
        {busy ? '正在新建…' : '＋ 新对话'}
      </button>
      <AnimatePresence>
        {open ? (
          <m.div
            className="pop show nc-pop"
            role="menu"
            aria-label="和谁聊？"
            initial={{ opacity: 0, scale: 0.97, y: -6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -6 }}
            transition={{ duration: 0.16 }}
            style={{ transformOrigin: 'top center' }}
          >
            <div className="nc-title">和谁聊？</div>
            {agents.map((a) => (
              <button
                key={a.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  onNew(a.id)
                }}
              >
                <Avatar agent={a.id} size={30} />
                <span className="em">
                  <b>
                    {a.name}
                    <small>{a.role}</small>
                  </b>
                  <i title={a.state}>{a.state}</i>
                </span>
              </button>
            ))}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}
