import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

interface Settings {
  burpMcpUrl?: string
  /**
   * Per panel, the models the researcher is willing to have work on that target, as substrings matched against whatever the
   * adapter reports. Configuration, not research evidence, so it lives here rather than in a scope revision: changing it
   * must not fork the scope version and stop every running agent.
   */
  modelAllowList?: Record<string, string[]>
}

const settingsPath = (dataDir: string) => join(dataDir, 'settings.json')

export function readKraflrSettings(dataDir: string): Settings {
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Settings : {}
  } catch { return {} }
}

/** A blank value for a key removes it, so clearing a setting (e.g. the Burp URL) actually clears it rather than saving an empty string. */
export function writeKraflrSettings(dataDir: string, patch: Settings) {
  const next: Settings = { ...readKraflrSettings(dataDir), ...patch }
  for (const key of Object.keys(next) as (keyof Settings)[]) if (!next[key]) delete next[key]
  const target = settingsPath(dataDir), temp = target + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  try { renameSync(temp, target) } finally { try { unlinkSync(temp) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
}

/**
 * The researcher's Burp MCP endpoint. KRAFLR_BURP_MCP_URL (an env var set before launching Kraflr) is a one-off
 * override for advanced use; the saved setting is the normal path, since depending on a shell env var to be present
 * every time Kraflr starts is fragile — many launch contexts (a non-interactive shell, a systemd unit, a different
 * terminal profile) never source a researcher's .bashrc at all.
 */
export function resolveBurpUrl(dataDir: string): string | undefined {
  const env = process.env.KRAFLR_BURP_MCP_URL?.trim()
  return env || readKraflrSettings(dataDir).burpMcpUrl
}

/** The models allowed to work on a panel, or undefined when the researcher has not restricted it. */
export function modelAllowList(dataDir: string, panelId: string): string[] | undefined {
  const saved = readKraflrSettings(dataDir).modelAllowList?.[panelId]
  return Array.isArray(saved) && saved.length ? saved : undefined
}

/** Replaces one panel's allow list. An empty list removes the restriction rather than forbidding everything. */
export function saveModelAllowList(dataDir: string, panelId: string, models: string[]) {
  const all = { ...readKraflrSettings(dataDir).modelAllowList }
  const cleaned = models.map((model) => model.trim().toLowerCase()).filter(Boolean).slice(0, 20)
  if (cleaned.length) all[panelId] = cleaned
  else delete all[panelId]
  writeKraflrSettings(dataDir, { modelAllowList: all })
  return cleaned
}

/**
 * Whether a model the adapter reported is one the researcher allowed. Kraflr cannot choose a model for a native agent — that
 * happens inside the agent's own interface — so this is a warning the researcher acts on, never a block that pretends
 * otherwise. A session whose model is not known yet is not flagged.
 */
export function modelOffList(dataDir: string, panelId: string, model: string | undefined) {
  const allowed = modelAllowList(dataDir, panelId)
  if (!allowed || !model?.trim()) return
  const reported = model.trim().toLowerCase()
  if (allowed.some((name) => reported.includes(name))) return
  return `Running on ${model}, which is not in this panel's allow list (${allowed.join(', ')}). Kraflr cannot change a native agent's model; switch it in the agent's own interface, or widen the list.`
}
