import { useEffect, useMemo, useState } from 'react'
import type { SessionRecord, StoredEvent } from '@trident/protocol'
import { actions, useStore } from '../store.js'
import { touchedFiles } from './task-data.js'

const emptyEvents: StoredEvent[] = []
const opLabel = { edit: '改动', delete: '删除', move: '移动' } as const

/** 「文件」 tab: files this conversation's tool calls edited, deleted or moved, newest first. */
export function FilesTab({ session }: { session: SessionRecord }) {
  const events = useStore((s) => s.events[session.id] ?? emptyEvents)
  const loaded = useStore((s) => s.historyLoaded.has(session.id))
  const [error, setError] = useState<string | null>(null)

  // The tab can be opened without the chat tab ever having loaded this session's history.
  useEffect(() => {
    if (loaded) return
    let current = true
    actions.loadEvents(session.id).catch((cause: unknown) => {
      if (current) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => {
      current = false
    }
  }, [session.id, loaded])
  const files = useMemo(() => touchedFiles(events, session.cwd), [events, session.cwd])

  if (files.length === 0) {
    if (error && !loaded) return <div className="empty" role="alert">读取这个会话失败：{error}</div>
    return (
      <div className="empty">
        {loaded || events.length > 0
          ? '这个会话还没有改过文件。（只统计员工汇报了路径的编辑操作。）'
          : '正在读取这个会话…'}
      </div>
    )
  }
  return (
    <ul className="fl-list">
      {files.map((f) => (
        <li key={f.path} title={f.path}>
          <span className={`fl-op ${f.op}`}>{opLabel[f.op]}</span>
          <span className="fl-path">{f.path}</span>
          {f.count > 1 ? <small>{f.count} 次</small> : null}
        </li>
      ))}
    </ul>
  )
}
