import { lstat, realpath, rm, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { ResearchStore } from '../server/db.ts'
import type { Panel } from '../shared/research.ts'
import { isActiveAgent, type AgentTerminalInfo } from '../shared/agent-terminal.ts'

const panelIdPattern = /^[a-f0-9-]{36}$/
const sessionIdPattern = /^[a-zA-Z0-9-]{1,80}$/
/** Saved names are printed to the researcher's terminal, so control characters never reach it. */
export const plain = (text: string) => text.replace(/\p{C}/gu, ' ')
const typeName = (panel: Panel) => panel.type === 'web' ? 'Web' : 'Source'

export function panelTable(panels: Panel[], sessions: AgentTerminalInfo[]) {
  if (!panels.length) return 'No research panels yet. Run kraflr to create one.'
  const rows = [['NAME', 'TYPE', 'SESSIONS', 'RUNNING', 'UPDATED', 'ID'], ...panels.map((panel) => {
    const own = sessions.filter((session) => session.panelId === panel.id)
    return [plain(panel.name), typeName(panel), String(own.length), String(own.filter(isActiveAgent).length), panel.updatedAt.slice(0, 10), panel.id]
  })]
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n')
}

/** An ID or exact name wins; a name that differs only in letter case is accepted when nothing matches exactly. */
export function matchPanels(panels: Panel[], wanted: string) {
  const byId = panels.filter((panel) => panel.id === wanted)
  if (byId.length) return byId
  const exact = panels.filter((panel) => panel.name === wanted)
  return exact.length ? exact : panels.filter((panel) => panel.name.toLowerCase() === wanted.toLowerCase())
}

const entry = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })

/** Everything on disk that belongs to one panel. `skipped` lists places Kraflr will not delete from, with the reason. */
export async function panelFiles(dataDir: string, store: ResearchStore, panelId: string) {
  if (!panelIdPattern.test(panelId)) throw new Error('Invalid panel ID.')
  const scratch = join(dataDir, 'agent-terminals')
  const candidates = [
    ...store.listSavedAgents().filter((agent) => agent.panelId === panelId && sessionIdPattern.test(agent.id)).map((agent) => join(scratch, agent.id)),
    join(scratch, 'claude-' + panelId),
    join(dataDir, 'traffic', panelId + '.jsonl'), join(dataDir, 'traffic', panelId + '.jsonl.1'),
    join(dataDir, 'maps', panelId + '.md'),
  ]
  const paths: string[] = [], skipped: string[] = []
  for (const path of candidates) if (await entry(path)) paths.push(path)
  // Prepared source and labs live under each workspace this panel has ever used; only the panel's own folder there is removed.
  for (const workspace of new Set(store.readPanel(panelId).scopeHistory.map((scope) => scope.workspacePath).filter(Boolean))) {
    const root = isAbsolute(workspace) ? await realpath(workspace).catch(() => undefined) : undefined
    if (!root) { skipped.push(`${workspace} (workspace not available; check it for .kraflr/${panelId})`); continue }
    const managed = join(root, '.kraflr'), target = join(managed, panelId)
    const parent = await entry(managed), own = parent && !parent.isSymbolicLink() ? await entry(target) : undefined
    if (parent?.isSymbolicLink() || own?.isSymbolicLink()) skipped.push(`${target} (a link points elsewhere; remove it yourself)`)
    else if (own && !paths.includes(target)) paths.push(target)
  }
  return { paths, skipped }
}

/** Files go first: if one cannot be removed, the panel stays listed and the deletion can be run again. */
export async function removePanel(dataDir: string, store: ResearchStore, panelId: string) {
  const files = await panelFiles(dataDir, store, panelId)
  for (const path of files.paths) {
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
    if (dirname(path).endsWith('.kraflr')) await rmdir(dirname(path)).catch(() => {})
  }
  store.deletePanel(panelId)
  return files
}
