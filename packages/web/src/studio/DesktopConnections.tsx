import { useCallback, useEffect, useState } from 'react'
import { desktopApi, type DesktopRoomRow, type DesktopStatusRow } from '../api.js'
import { buildDesktopCreateRequest, desktopCreateLocations, emptyDesktopCreateDraft, type DesktopCreateDraft, type DesktopCreateLocation } from '../desktop-create.js'
import './desktop-connections.css'

const states: Record<string, string> = { idle: '可接收', queue_ready: '可交由原生队列', busy: '忙碌，消息排队', offline: '离线', needs_setup: '需要初始化' }

/** Shows the native conversations and groups selected by the owner. */
export function DesktopConnections() {
  const [rows, setRows] = useState<DesktopStatusRow[]>([])
  const [rooms, setRooms] = useState<DesktopRoomRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [name, setName] = useState('新的协作组')
  const [draft, setDraft] = useState<DesktopCreateDraft>(() => emptyDesktopCreateDraft())
  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    const [status, groups] = await Promise.all([desktopApi.status(signal), desktopApi.rooms(signal)])
    if (!signal?.aborted) { setRows(status); setRooms(groups); setError(null) }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => controller.abort()
  }, [refresh])
  const act = async (id: string, work: () => Promise<unknown>): Promise<void> => {
    setBusy(id)
    try { await work(); await refresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(null) }
  }
  const titles = new Map(rows.map(row => [row.endpoint.id, row.endpoint.title]))
  return <div className="desktop-connections">
    <div className="desktop-heading"><div><h2>原聊天互联</h2><p>各应用保留原对话与上下文，在选定的协作组内直接通信。</p></div>
      <button disabled={busy !== null} onClick={() => void act('refresh', () => refresh())}>刷新</button></div>
    {error ? <p className="err" role="alert">{error}</p> : null}
    {rows.length === 0 ? <p>还没有绑定原聊天。告诉负责接入的 agent 要连接哪些已有对话，或在下面新建一个 Antigravity 或 Codex 聊天。</p> : null}
    <div className="desktop-endpoints">{rows.map(({ endpoint, readiness }) => <article key={endpoint.id}>
      <div className="desktop-heading"><div><small>{endpoint.surface}</small><h3>{endpoint.title}</h3></div>
        <span className={endpoint.paused ? 'desktop-paused' : 'desktop-readiness'}>{endpoint.paused ? '已暂停' : readiness ? states[readiness.state] ?? readiness.state : '尚未检查'}</span></div>
      {readiness?.detail ? <p>{readiness.detail}</p> : null}
      <p className="desktop-workspace">{endpoint.cwd ?? '未关联项目'}</p>
      <details><summary>对话标识</summary><code>{endpoint.nativeId}</code></details>
      <div className="desktop-actions">
        <button disabled={busy !== null || endpoint.paused} onClick={() => void act(endpoint.id, () => desktopApi.probe(endpoint.id))}>检查连接</button>
        <button disabled={busy !== null} onClick={() => void act(endpoint.id, () => desktopApi.pauseEndpoint(endpoint.id, !endpoint.paused))}>{endpoint.paused ? '恢复接收' : '暂停接收'}</button>
      </div>
    </article>)}</div>
    {rooms.length > 0 ? <h3>协作组</h3> : null}
    {rooms.map(room => <article key={room.id} className="desktop-room"><div><h3>{room.name}</h3><p>{room.members.map(id => titles.get(id) ?? id).join(' · ')}</p><small>单条交接链最多 {room.maxHops} 轮 · 本次协作消息 {room.sent}/{room.maxMessages}</small></div>
      <button disabled={busy !== null} onClick={() => void act(room.id, () => desktopApi.pauseRoom(room.id, !room.paused && room.sent < room.maxMessages))}>{room.sent >= room.maxMessages ? '重新授权协作' : room.paused ? '恢复协作' : '暂停协作'}</button></article>)}
    {rows.length >= 2 ? <article className="desktop-create"><h3>组成协作组</h3>
      <label>协作组名称<input value={name} onChange={event => setName(event.target.value)} /></label>
      {rows.map(({ endpoint }) => <label key={endpoint.id}><input type="checkbox" checked={selected.includes(endpoint.id)}
        onChange={event => setSelected(previous => event.target.checked ? [...previous, endpoint.id] : previous.filter(id => id !== endpoint.id))} />{endpoint.title}</label>)}
      <button disabled={busy !== null || selected.length < 2 || !name.trim()} onClick={() => void act('create-room', async () => {
        await desktopApi.createRoom(name.trim(), selected); setSelected([])
      })}>连接选中的原聊天</button>
    </article> : null}
    <article className="desktop-create desktop-new-chat"><h3>新建聊天</h3>
      <p>{draft.surface === 'codex'
        ? '在 Codex 桌面版里开一个新线程：Trident 建好线程后把开场内容排进去，由桌面版自己处理（窗口不会跳到前台），并自动登记到这里，之后可以拉进协作组。'
        : '在 Antigravity 桌面版里开一个新对话，它会马上开始处理开场内容，并自动登记到这里，之后可以拉进协作组。'}
        {draft.location === 'project' ? ` 新项目会建在「~/Documents/Trident 项目/${draft.project.trim() || '项目名'}」并 git init，由它在里面自主推进${draft.surface === 'codex' ? '（目录可写、可联网；审批策略不变，沿用你的 Codex 配置）' : ''}。` : ''}</p>
      <label>应用<select value={draft.surface} disabled={busy === 'create-chat'} onChange={event => {
        const surface = event.target.value === 'codex' ? 'codex' : 'antigravity'
        setDraft(previous => ({ ...previous, surface, model: '', location: desktopCreateLocations(surface).includes(previous.location) ? previous.location : 'project' }))
      }}>
        <option value="antigravity">Antigravity</option><option value="codex">Codex</option>
      </select></label>
      <label>标题<input value={draft.title} maxLength={200} disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, title: event.target.value }))} /></label>
      <label>位置<select value={draft.location} disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, location: event.target.value as DesktopCreateLocation }))}>
        {desktopCreateLocations(draft.surface).map(location => <option key={location} value={location}>{{ project: '新建项目文件夹', existing: '已有目录', none: '不建文件夹' }[location]}</option>)}
      </select></label>
      {draft.location === 'project'
        ? <label>项目名<input value={draft.project} placeholder="例如 记账应用" disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, project: event.target.value }))} /></label>
        : null}
      {draft.location === 'existing'
        ? <label>项目目录<input value={draft.cwd} placeholder="绝对路径，例如 /Users/你/项目" disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, cwd: event.target.value }))} /></label>
        : null}
      {draft.surface === 'codex'
        ? <label>模型<input value={draft.model} maxLength={64} placeholder="留空用 Codex 默认" disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, model: event.target.value }))} /></label>
        : <label>模型<select value={draft.model} disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, model: event.target.value }))}>
          <option value="">应用默认</option><option value="flash_lite">Flash Lite</option><option value="flash">Flash</option><option value="pro">Pro</option>
        </select></label>}
      <label className="desktop-prompt">开场内容<textarea rows={4} maxLength={20000} value={draft.prompt} placeholder={draft.location === 'project' ? '要它做什么项目、做到什么程度' : undefined} disabled={busy === 'create-chat'} onChange={event => setDraft(previous => ({ ...previous, prompt: event.target.value }))} /></label>
      {(() => {
        const built = buildDesktopCreateRequest(draft)
        return <>
          {'problem' in built && (draft.title || draft.prompt || draft.project || draft.cwd) ? <small>{built.problem}</small> : null}
          <button disabled={busy !== null || 'problem' in built} onClick={() => void act('create-chat', async () => {
            if ('problem' in built) return
            await desktopApi.createConversation(built.request)
            setDraft(previous => ({ ...emptyDesktopCreateDraft(previous.surface), location: previous.location, cwd: previous.cwd }))
          })}>{busy === 'create-chat' ? '正在新建…' : '新建并登记'}</button>
        </>
      })()}
    </article>
  </div>
}
