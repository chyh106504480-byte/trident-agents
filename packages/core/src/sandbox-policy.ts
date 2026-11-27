import { homedir } from 'node:os'
import { resolve } from 'node:path'

/** Credential and agent-state directories that worker code must never read or write. */
export function sandboxDeniedDirectories(home = homedir()): string[] {
  return [
    '.trident', '.ssh', '.codex', '.claude', '.gemini', '.dsh', '.aws', '.azure',
    '.gnupg', '.kube', '.docker', '.config/gh', '.config/gcloud', 'Library/Keychains',
  ].map((name) => resolve(home, name))
}
