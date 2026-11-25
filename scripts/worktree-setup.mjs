import { lstat, mkdir, readFile, readdir, readlink, realpath, rmdir, symlink, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'

const CACHE_DIRECTORIES = new Set(['.vite', '.vite-temp', '.cache'])

async function exists(target) {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function isInside(parent, target, allowSame = false) {
  const relative = path.relative(parent, target)
  return (allowSame && relative === '')
    || (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function assertInsideWorktree(target, worktree, label, allowSame = false) {
  const actual = await realpath(target)
  if (!isInside(worktree, actual, allowSame)) {
    throw new Error(`${label}的真实路径不在 worktree 内：${target} -> ${actual}`)
  }
  return actual
}

async function assertNodeModulesParent(destination, worktree) {
  const parent = path.dirname(destination)
  await assertInsideWorktree(parent, worktree, `node_modules 父目录 ${parent}`, true)
}

async function ensureNodeModulesDirectory(destination, worktree) {
  await assertNodeModulesParent(destination, worktree)
  if (!(await exists(destination))) {
    await mkdir(destination)
    return
  }
  const stat = await lstat(destination)
  if (stat.isSymbolicLink()) {
    await unlink(destination)
    await mkdir(destination)
    return
  }
  if (!stat.isDirectory()) throw new Error(`node_modules 不是目录，拒绝覆盖：${destination}`)
  await assertInsideWorktree(destination, worktree, `node_modules ${destination}`)
}

async function ensureCacheDirectory(target, worktree) {
  if (!(await exists(target))) {
    await mkdir(target)
    return
  }
  const stat = await lstat(target)
  if (stat.isSymbolicLink()) {
    await unlink(target)
    await mkdir(target)
    return
  }
  if (!stat.isDirectory()) throw new Error(`缓存路径不是目录，拒绝删除：${target}`)
  await assertInsideWorktree(target, worktree, `缓存目录 ${target}`)
}

async function removeOverlayEntry(target, worktree) {
  const stat = await lstat(target)
  if (stat.isSymbolicLink()) {
    await unlink(target)
    return
  }
  if (!stat.isDirectory()) {
    throw new Error(`叠加层里存在真实文件或特殊条目，拒绝删除：${target}`)
  }
  await assertInsideWorktree(target, worktree, `待清理目录 ${target}`)
  for (const entry of await readdir(target)) await removeOverlayEntry(path.join(target, entry), worktree)
  await rmdir(target)
}

async function clearNodeModules(destination, worktree) {
  await ensureNodeModulesDirectory(destination, worktree)
  for (const entry of await readdir(destination)) {
    const target = path.join(destination, entry)
    if (CACHE_DIRECTORIES.has(entry)) {
      await ensureCacheDirectory(target, worktree)
      continue
    }
    await removeOverlayEntry(target, worktree)
  }
}

async function workspaceDirectories(root) {
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  if (!Object.hasOwn(manifest, 'workspaces')) return []
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages
  if (!Array.isArray(patterns)) throw new Error('package.json workspaces 必须是数组')

  const directories = new Set()
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.startsWith('!')) continue
    const segments = pattern.split('/')
    let candidates = [root]
    for (const segment of segments) {
      const next = []
      for (const candidate of candidates) {
        if (!segment.includes('*') && !segment.includes('?')) {
          next.push(path.join(candidate, segment))
          continue
        }
        const source = `^${segment.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\?/g, '.')}$`
        const matcher = new RegExp(source)
        for (const entry of await readdir(candidate, { withFileTypes: true })) {
          if (entry.isDirectory() && matcher.test(entry.name)) next.push(path.join(candidate, entry.name))
        }
      }
      candidates = next
    }
    for (const candidate of candidates) {
      if (await exists(path.join(candidate, 'package.json'))) directories.add(candidate)
    }
  }
  return [...directories].sort()
}

async function workspaceMap(root) {
  const result = new Map()
  if (!(await exists(path.join(root, 'package.json')))) return result
  for (const directory of await workspaceDirectories(root)) {
    const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
    if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
      throw new Error(`workspace 没有包名：${path.relative(root, directory)}`)
    }
    result.set(manifest.name, path.relative(root, directory))
  }
  return result
}

function packageNameAt(parentName, entryName) {
  return parentName ? `${parentName}/${entryName}` : entryName
}

async function linkAbsolute(source, destination) {
  await symlink(source, destination)
}

async function linkWorkspace(relativeDirectory, destination, worktree) {
  const target = path.join(worktree, relativeDirectory)
  await symlink(path.relative(path.dirname(destination), target), destination)
}

function mapWorkspaceTarget(target, project, worktree, workspaces) {
  for (const [packageName, relativeDirectory] of workspaces) {
    const roots = [
      path.join(project, 'node_modules', ...packageName.split('/')),
      path.join(project, relativeDirectory),
    ]
    for (const root of roots) {
      if (!isInside(root, target, true)) continue
      return path.join(worktree, relativeDirectory, path.relative(root, target))
    }
  }
  return null
}

async function copyBin(source, destination, project, worktree, workspaces) {
  await mkdir(destination, { recursive: true })
  for (const entry of await readdir(source)) {
    const sourceEntry = path.join(source, entry)
    const destinationEntry = path.join(destination, entry)
    const linked = await readlink(sourceEntry).catch(() => null)
    const literalTarget = linked === null
      ? sourceEntry
      : path.resolve(path.dirname(sourceEntry), linked)
    const workspaceTarget = mapWorkspaceTarget(literalTarget, project, worktree, workspaces)
    if (workspaceTarget !== null) {
      await symlink(path.relative(path.dirname(destinationEntry), workspaceTarget), destinationEntry)
    } else {
      await symlink(literalTarget, destinationEntry)
    }
  }
}

async function populateNodeModules(source, destination, workspaces, project, worktree, scope = null) {
  await mkdir(destination, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const sourceEntry = path.join(source, entry.name)
    const destinationEntry = path.join(destination, entry.name)
    if (scope === null && CACHE_DIRECTORIES.has(entry.name)) {
      await ensureCacheDirectory(destinationEntry, worktree)
      continue
    }
    if (scope === null && entry.name === '.bin') {
      await copyBin(sourceEntry, destinationEntry, project, worktree, workspaces)
      continue
    }
    if (entry.name.startsWith('@') && scope === null && entry.isDirectory()) {
      await populateNodeModules(sourceEntry, destinationEntry, workspaces, project, worktree, entry.name)
      continue
    }
    const packageName = packageNameAt(scope, entry.name)
    const workspaceDirectory = workspaces.get(packageName)
    if (workspaceDirectory !== undefined) {
      await linkWorkspace(workspaceDirectory, destinationEntry, worktree)
    } else {
      await linkAbsolute(sourceEntry, destinationEntry)
    }
  }
}

function packageJsonResolution(requireFrom, packageName) {
  const search = requireFrom.resolve.paths(packageName) ?? []
  for (const nodeModules of search) {
    const candidate = path.join(nodeModules, ...packageName.split('/'), 'package.json')
    try {
      return requireFrom.resolve(candidate)
    } catch {
      // Package exports intentionally hide package.json, so resolve its absolute candidate.
    }
  }
  throw new Error(`无法解析 ${packageName}/package.json`)
}

async function verifyResolution(worktree, workspaces) {
  const entries = [...workspaces.entries()]
  const failures = []
  for (const [packageName, relativeDirectory] of entries) {
    const other = entries.find(([, candidate]) => candidate !== relativeDirectory)?.[1] ?? relativeDirectory
    const bases = [worktree, path.join(worktree, other)]
    for (const base of bases) {
      const requireFrom = createRequire(path.join(base, 'package.json'))
      try {
        const resolved = await realpath(packageJsonResolution(requireFrom, packageName))
        if (!isInside(worktree, resolved)) failures.push(`${packageName} -> ${resolved}`)
      } catch (error) {
        failures.push(`${packageName} -> ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (failures.length > 0) {
    console.error('workspace 包解析到了 worktree 外面：')
    for (const failure of failures) console.error(failure)
    throw new Error('workspace 包解析自检失败')
  }
}

async function planVenvLink(project, worktree) {
  const source = path.join(project, '.venv')
  if (!(await exists(source))) return null

  const sourceStat = await lstat(source)
  if (!sourceStat.isDirectory() && !sourceStat.isSymbolicLink()) return null

  let actualSource
  try {
    actualSource = await realpath(source)
  } catch (error) {
    throw new Error(`无法解析项目 .venv 的真实路径：${source}（${error instanceof Error ? error.message : String(error)}）`)
  }

  const destination = path.join(worktree, '.venv')
  await assertInsideWorktree(path.dirname(destination), worktree, '.venv 父目录', true)
  if (!(await exists(destination))) return { source: actualSource, destination }

  const destinationStat = await lstat(destination)
  if (destinationStat.isSymbolicLink()) {
    let actualDestination
    try {
      actualDestination = await realpath(destination)
    } catch (error) {
      const linked = await readlink(destination).catch(() => '<无法读取>')
      throw new Error(`worktree 里的 .venv 是无法解析的符号链接，拒绝覆盖：${destination} -> ${linked}（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (actualDestination === actualSource) return null
    throw new Error(`worktree 里的 .venv 符号链接指向别处，拒绝覆盖：${destination} -> ${actualDestination}（应为 ${actualSource}）`)
  }

  const kind = destinationStat.isDirectory()
    ? '目录'
    : destinationStat.isFile()
      ? '文件'
      : '特殊条目'
  throw new Error(`worktree 里的 .venv 是${kind}，拒绝覆盖：${destination}`)
}

async function setupNodeModules(project, worktree) {
  const workspaces = await workspaceMap(project)
  const overlays = [{
    source: path.join(project, 'node_modules'),
    destination: path.join(worktree, 'node_modules'),
  }]
  for (const relativeDirectory of workspaces.values()) {
    const source = path.join(project, relativeDirectory, 'node_modules')
    if (await exists(source)) {
      overlays.push({ source, destination: path.join(worktree, relativeDirectory, 'node_modules') })
    }
  }

  for (const { destination } of overlays) await assertNodeModulesParent(destination, worktree)
  for (const { destination } of overlays) await clearNodeModules(destination, worktree)
  for (const { source, destination } of overlays) {
    await populateNodeModules(source, destination, workspaces, project, worktree)
  }
  await verifyResolution(worktree, workspaces)
}

async function main(project, worktree) {
  const venvLink = await planVenvLink(project, worktree)
  if (await exists(path.join(project, 'node_modules'))) {
    await setupNodeModules(project, worktree)
  }
  if (venvLink !== null) await symlink(venvLink.source, venvLink.destination)
}

async function validatedEnvironment() {
  const projectInput = process.env.TRIDENT_PROJECT_ROOT
  const worktreeInput = process.env.TRIDENT_WORKTREE
  if (!projectInput || !worktreeInput) {
    throw new Error(`必须同时设置 TRIDENT_PROJECT_ROOT 和 TRIDENT_WORKTREE；实际值：project=${projectInput ?? '<未设置>'}，worktree=${worktreeInput ?? '<未设置>'}`)
  }

  let project
  try {
    project = await realpath(projectInput)
  } catch (error) {
    throw new Error(`无法解析主仓库真实路径：${projectInput}（${error instanceof Error ? error.message : String(error)}）`)
  }
  const expectedRoot = path.join(project, '.trident', 'worktrees')
  let worktreeRoot
  try {
    worktreeRoot = await realpath(expectedRoot)
  } catch (error) {
    throw new Error(`无法解析 worktree 根目录真实路径：${expectedRoot}（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (worktreeRoot !== expectedRoot) {
    throw new Error(`worktree 根目录真实路径不正确：期望 ${expectedRoot}，实际 ${worktreeRoot}`)
  }
  let worktree
  try {
    worktree = await realpath(worktreeInput)
  } catch (error) {
    throw new Error(`无法解析 TRIDENT_WORKTREE 真实路径：${worktreeInput}（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (path.dirname(worktree) !== worktreeRoot) {
    throw new Error(`TRIDENT_WORKTREE 必须是 worktree 根目录的直接子目录：根目录 ${worktreeRoot}，实际 ${worktree}`)
  }
  return { project, worktree }
}

try {
  const { project, worktree } = await validatedEnvironment()
  await main(project, worktree)
} catch (error) {
  console.error(`worktree 依赖接入失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
