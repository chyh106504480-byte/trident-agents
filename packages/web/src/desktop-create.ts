/** Where a newly created desktop chat works: a new Trident project folder, an existing directory, or none. */
export type DesktopCreateLocation = 'project' | 'existing' | 'none'

/** The owner's form state for creating a visible desktop chat. */
export type DesktopCreateDraft = {
  surface: 'antigravity' | 'codex'
  title: string
  prompt: string
  model: string
  location: DesktopCreateLocation
  project: string
  cwd: string
}

/** The body sent to `POST /api/desktop/conversations`. */
export type DesktopCreateRequest = {
  surface: 'antigravity' | 'codex'
  title: string
  prompt: string
  model?: string
  project?: string
  cwd?: string
}

/** A fresh form; both apps default to a new project folder because created chats are meant to work on their own. */
export const emptyDesktopCreateDraft = (surface: DesktopCreateDraft['surface'] = 'codex'): DesktopCreateDraft =>
  ({ surface, title: '', prompt: '', model: '', location: 'project', project: '', cwd: '' })

/** Locations each app supports: Antigravity cannot be pinned to an existing workspace, Codex always needs a directory. */
export const desktopCreateLocations = (surface: DesktopCreateDraft['surface']): DesktopCreateLocation[] =>
  surface === 'codex' ? ['project', 'existing'] : ['project', 'none']

/** Mirrors the hub's project-name rule so the button only enables for a request the hub would accept. */
export function projectNameProblem(name: string): string | null {
  const value = name.trim()
  if (!value) return '请填写项目名'
  // Like the hub: length in code points after trimming, separators and control characters in the raw input.
  if ([...value].length > 80) return '项目名最多 80 个字符'
  if (value.startsWith('.')) return '项目名不能以 . 开头'
  if (/[/\\\p{Cc}]/u.test(name)) return '项目名不能含斜杠或控制字符'
  return null
}

/** Validates the form and builds the request, or says what is missing. */
export function buildDesktopCreateRequest(draft: DesktopCreateDraft): { request: DesktopCreateRequest } | { problem: string } {
  const title = draft.title.trim()
  if (!title) return { problem: '请填写标题' }
  if (!draft.prompt.trim()) return { problem: '请填写开场内容' }
  if (!desktopCreateLocations(draft.surface).includes(draft.location)) return { problem: '这个应用不支持所选的位置' }
  const model = draft.model.trim()
  const request: DesktopCreateRequest = { surface: draft.surface, title, prompt: draft.prompt, ...(model ? { model } : {}) }
  if (draft.location === 'project') {
    const problem = projectNameProblem(draft.project)
    if (problem) return { problem }
    request.project = draft.project.trim()
  } else if (draft.location === 'existing') {
    const cwd = draft.cwd.trim()
    if (!cwd.startsWith('/')) return { problem: '项目目录要填绝对路径' }
    request.cwd = cwd
  }
  return { request }
}
