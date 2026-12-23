import { open, realpath } from 'node:fs/promises'
import { resolve, relative, isAbsolute } from 'node:path'

/**
 * Reading a bounded file an agent names, without letting it aim a command at arbitrary files. Extracted from the CLI so the
 * guard can be tested on its own: the rule is that the file must live inside a Kraflr-owned folder for this session, and
 * nothing outside one is read, however the path is spelled.
 */

/** True when `path` (already realpath-resolved) sits inside `root`, or is `root` itself. A missing or unreadable root is not a match. */
export async function insideFolder(root: string, path: string) {
  try {
    const offset = relative(await realpath(root), path)
    return !(isAbsolute(offset) || offset === '..' || offset.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')))
  } catch { return false }
}

/** Read a bounded file that must live inside this session's scratch (or working) folder, so an agent cannot aim a command at arbitrary files. */
export async function scratchFile(rest: string[], usage: string, limit: number) {
  if (rest[0] !== '--file' || !rest[1]) throw new Error(`Use kraflr agent ${usage} from this session’s scratch folder.`)
  const scratch = process.env.KRAFLR_AGENT_SCRATCH
  // Without this, a shell whose cwd has moved elsewhere (for example into a pinned source checkout) would compare the
  // file against itself and always pass, silently defeating the point of the check.
  if (!scratch) throw new Error('KRAFLR_AGENT_SCRATCH is not set in this shell; Kraflr sets it for every agent session.')
  const path = await realpath(resolve(rest[1]))
  // Claude Code runs from one panel-stable working folder while KRAFLR_AGENT_SCRATCH names the per-session folder, so a file the
  // agent writes with its own tools lands in the working folder, not the scratch folder. Accept either Kraflr-owned folder; nothing outside them.
  const roots = [scratch, process.env.KRAFLR_AGENT_WORKDIR].filter((dir): dir is string => !!dir)
  let allowed = false
  for (const dir of roots) if (await insideFolder(dir, path)) { allowed = true; break }
  if (!allowed) throw new Error('Keep the file inside the current session scratch folder.')
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(limit + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead > limit) throw new Error('The file is too large.')
    return buffer.toString('utf8', 0, bytesRead)
  } finally { await file.close() }
}
