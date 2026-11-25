#!/usr/bin/env node
/**
 * Builds `Trident.app` — a double-clickable macOS launcher.
 *
 * Deliberately a thin wrapper rather than a packaged Electron distribution: it
 * runs the code in this repo, so a rebuild is picked up without repackaging, and
 * it needs no extra tooling. The trade-off is that the app is tied to this
 * checkout; moving or deleting the repo breaks it.
 */
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(repoRoot, 'dist-app')
const appDir = join(outDir, 'Trident.app')
const contents = join(appDir, 'Contents')
const macos = join(contents, 'MacOS')
const resources = join(contents, 'Resources')

const entry = join(repoRoot, 'packages', 'desktop', 'dist', 'main.js')
if (!existsSync(entry)) {
  console.error('✗ 桌面程序还没构建：先跑 `npm run build:ts`')
  process.exit(1)
}

rmSync(appDir, { recursive: true, force: true })
mkdirSync(macos, { recursive: true })
mkdirSync(resources, { recursive: true })
copyFileSync(join(repoRoot, 'packages', 'desktop', 'assets', 'icon.icns'), join(resources, 'icon.icns'))

writeFileSync(
  join(contents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Trident</string>
  <key>CFBundleDisplayName</key><string>Trident</string>
  <key>CFBundleIdentifier</key><string>dev.local.trident</string>
  <key>CFBundleVersion</key><string>0.1.0</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundleExecutable</key><string>Trident</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`,
)

// `exec` so the Electron process replaces the shell and macOS tracks the right
// pid; the login shell gives it the user's PATH (node, dsh, claude, codex).
const launcher = join(macos, 'Trident')
writeFileSync(
  launcher,
  `#!/bin/sh
cd ${JSON.stringify(repoRoot)} || exit 1
exec /bin/zsh -lc 'exec ./node_modules/.bin/electron packages/desktop/dist/main.js'
`,
)
chmodSync(launcher, 0o755)

console.log(`✓ 已生成 ${appDir}`)
console.log('')
console.log('  双击即可运行。想放进启动台就拖到 /Applications：')
console.log(`    cp -R ${JSON.stringify(appDir)} /Applications/`)
console.log('')
console.log('  注意：它运行的是这个仓库里的代码，仓库移动或删除后会失效。')
