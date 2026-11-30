import { existsSync } from 'node:fs'
import { lstat, mkdtemp, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { openStore } from '../server/db.ts'
import { acquireWorkspaceLock } from '../server/workspace-lock.ts'
import { isActiveAgent, type AgentTerminalInfo } from '../shared/agent-terminal.ts'
import { address, RpcClient } from './ipc.ts'
import { matchPanels, panelFiles, plain, removePanel } from './panels.ts'

const repository = 'plexavo/kraflr-agent'
const kept = 'Kept: reports and briefs exported into your workspaces, and the chat history Claude Code, Cline and OpenCode store themselves.'

export interface Terminal { ask(question: string): Promise<string>; log(text: string): void }
const terminal: Terminal = {
  async ask(question) {
    const input = createInterface({ input: process.stdin, output: process.stdout })
    // Ctrl+C or a closed input counts as "no".
    try { return await new Promise<string>((done) => { input.once('close', () => done('')); input.question(question).then(done, () => done('')) }) }
    finally { input.close() }
  },
  log(text) { console.log(text) },
}

export async function packageVersion(root: string) {
  return String((JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string }).version)
}

/** Deleting, upgrading and uninstalling belong to the researcher. This stops accidents; it is not a sandbox. */
export function requireResearcher(command: string, env = process.env, interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
  if (env.KRAFLR_AGENT_ID || env.KRAFLR_AGENT_TOKEN || env.KRAFLR_SOCKET) throw new Error(`kraflr ${command} is not available inside an agent session. Run it in your own terminal.`)
  if (!interactive) throw new Error(`kraflr ${command} needs an interactive terminal.`)
}

async function lockWhenFree(dataDir: string) {
  for (let attempt = 0; ; attempt++) {
    try { return await acquireWorkspaceLock(dataDir) }
    catch (error) { if (attempt >= 150) throw error; await delay(100) }
  }
}

/** Run `action` while no runtime owns the data folder. An idle runtime is stopped; one with running agents is left alone. */
export async function withStoppedRuntime<T>(dataDir: string, action: () => Promise<T>): Promise<T> {
  if (!existsSync(dataDir)) return action()
  let rpc: RpcClient | undefined
  try { rpc = new RpcClient(await address(dataDir)); await rpc.call('ping', {}, 1500) }
  catch { rpc?.close(); rpc = undefined }
  if (rpc) {
    try {
      const sessions = await rpc.call('api', { path: '/api/agents/sessions' }) as AgentTerminalInfo[]
      const active = sessions.filter(isActiveAgent)
      if (active.length) throw new Error(`Agents are still running (${active.map((agent) => plain(agent.label)).join(', ')}). Finish your work, run kraflr stop, then try again.`)
      await rpc.call('stop')
    } finally { rpc.close() }
  }
  const release = await lockWhenFree(await realpath(dataDir))
  try { return await action() } finally { await release() }
}

export async function deletePanels(dataDir: string, args: string[], io: Terminal = terminal) {
  const all = args.length === 2 && args[0] === 'all' && args[1] === 'panels'
  if (!args.length) throw new Error('Use kraflr delete <panel name or ID>, or kraflr delete all panels.')
  if (!all && args.length > 1) throw new Error('Put a panel name with spaces in quotes: kraflr delete "My panel". To delete every panel: kraflr delete all panels.')
  const database = join(dataDir, 'kraflr.sqlite')
  if (!existsSync(database)) throw new Error('No saved research in ' + dataDir + '.')
  await withStoppedRuntime(dataDir, async () => {
    const store = openStore(database)
    try {
      const panels = store.listPanels()
      const targets = all ? panels : matchPanels(panels, args[0]!)
      if (all && !targets.length) { io.log('There are no research panels to delete.'); return }
      if (!targets.length) throw new Error(`No research panel is called "${plain(args[0]!)}". List them with kraflr panels.`)
      if (!all && targets.length > 1) throw new Error('Several panels share that name. Delete one by its ID:\n' + targets.map((panel) => `  kraflr delete ${panel.id}   (updated ${panel.updatedAt.slice(0, 10)})`).join('\n'))
      io.log(`This permanently deletes ${targets.length === 1 ? 'this research panel' : `all ${targets.length} research panels`}, with scope, leads, findings and saved sessions:`)
      for (const panel of targets) {
        const sessions = store.listSavedAgents().filter((agent) => agent.panelId === panel.id).length
        io.log(`\n  ${plain(panel.name)}  (${panel.type}, ${sessions} saved session${sessions === 1 ? '' : 's'}, ${panel.id})`)
        const files = await panelFiles(dataDir, store, panel.id)
        for (const path of files.paths) io.log('    ' + path)
        for (const path of files.skipped) io.log('    not removed: ' + path)
      }
      io.log('\n' + kept)
      const expected = all ? 'delete all' : targets[0]!.name
      const answer = await io.ask(`\nType ${all ? '"delete all"' : 'the panel name'} to confirm: `)
      if (answer.trim() !== expected.trim()) { io.log('Nothing was deleted.'); return }
      for (const panel of targets) { await removePanel(dataDir, store, panel.id); io.log('Deleted ' + plain(panel.name) + '.') }
      // With no panels left, anything still in these folders is an orphan.
      if (all) for (const name of ['agent-terminals', 'traffic', 'maps', 'terminal-runtime.log']) await rm(join(dataDir, name), { recursive: true, force: true, maxRetries: 3 })
    } finally { store.close() }
  })
}

/** The folder that holds `app/`, when this is a release the Linux installer put there. */
export function installedRelease(root: string, platform = process.platform) {
  const app = resolve(root)
  return platform === 'linux' && basename(app) === 'app' && existsSync(join(app, 'runtime', 'bin', 'node')) ? dirname(app) : undefined
}

/** `kraflr` command files that start this copy of Kraflr, with the install folder written in each. */
export async function ownCommands(root: string, env = process.env) {
  const entry = await realpath(join(root, 'bin', 'kraflr.mjs'))
  const folders = [env.KRAFLR_BIN_DIR, join(homedir(), '.local', 'bin'), ...(env.PATH ?? '').split(delimiter)]
  const found: { path: string; home: string }[] = []
  for (const folder of new Set(folders)) {
    if (!folder || !isAbsolute(folder)) continue
    const path = join(folder, 'kraflr'), info = await lstat(path).catch(() => undefined)
    if (!info?.isFile() || info.size > 4096) continue
    for (const [, quoted] of (await readFile(path, 'utf8')).matchAll(/["']([^"'\r\n]*kraflr\.mjs)["']/g)) {
      if (await realpath(quoted!).catch(() => '') !== entry) continue
      found.push({ path, home: dirname(dirname(dirname(quoted!))) })
      break
    }
  }
  return found
}

export async function latestVersion(fetcher: typeof fetch = fetch) {
  const response = await fetcher(`https://github.com/${repository}/releases/latest`, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
  const match = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(response.headers.get('location') ?? '')
  if (!match) throw new Error('Could not read the latest release from GitHub. Check your connection and try again.')
  return match[1]!
}

export function isNewer(candidate: string, current: string) {
  const a = candidate.split('.').map(Number), b = current.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!
  return false
}

async function runInstaller(script: string, env: NodeJS.ProcessEnv) {
  const folder = await mkdtemp(join(tmpdir(), 'kraflr-upgrade-'))
  try {
    const file = join(folder, 'install.sh')
    await writeFile(file, script, { mode: 0o700 })
    return spawnSync('sh', [file], { stdio: 'inherit', env }).status === 0
  } finally { await rm(folder, { recursive: true, force: true }) }
}

export async function upgrade({ root, dataDir, io = terminal, platform = process.platform, env = process.env, fetcher = fetch, install = runInstaller }:
  { root: string; dataDir: string; io?: Terminal; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; install?: typeof runInstaller }) {
  const home = installedRelease(root, platform)
  if (!home) throw new Error('kraflr upgrade works on a release installed on Linux or WSL2. In a source checkout, use git pull, then pnpm install --frozen-lockfile.')
  const current = await packageVersion(root), latest = await latestVersion(fetcher)
  if (!isNewer(latest, current)) { io.log(`Kraflr Agent ${current} is up to date.`); return }
  io.log(`Upgrading Kraflr Agent ${current} to ${latest}.`)
  // The installer that shipped with that release, so its steps match its files.
  const response = await fetcher(`https://raw.githubusercontent.com/${repository}/v${latest}/install.sh`, { signal: AbortSignal.timeout(20_000) })
  const script = response.ok ? await response.text() : ''
  if (!script.startsWith('#!/bin/sh') || !script.trimEnd().endsWith('main "$@"')) throw new Error('The installer could not be downloaded completely. Nothing was changed.')
  const command = (await ownCommands(root, env))[0]
  await withStoppedRuntime(dataDir, async () => {})
  const done = await install(script, { ...env, KRAFLR_VERSION: latest, KRAFLR_INSTALL_DIR: command?.home ?? home,
    KRAFLR_BIN_DIR: command ? dirname(command.path) : env.KRAFLR_BIN_DIR ?? join(homedir(), '.local', 'bin') })
  if (!done) throw new Error(`The upgrade did not finish. See the installer message above.`)
  io.log('Your research data was not changed.')
}

/** Only files Kraflr creates, and only in a folder that holds its database, so a mistaken --data-dir cannot lose other files. */
async function purgeData(dataDir: string, io: Terminal) {
  const database = join(dataDir, 'kraflr.sqlite')
  if (!existsSync(database)) { io.log('No Kraflr database in ' + dataDir + ', so nothing there was deleted.'); return }
  const store = openStore(database)
  try {
    for (const panel of store.listPanels()) for (const path of (await removePanel(dataDir, store, panel.id)).skipped) io.log('Not removed: ' + path)
  } finally { store.close() }
  for (const name of ['agent-terminals', 'traffic', 'maps', 'skills', 'settings.json', 'terminal-runtime.json', 'terminal-runtime.log', 'kraflr.sqlite-wal', 'kraflr.sqlite-shm', 'kraflr.sqlite']) {
    await rm(join(dataDir, name), { recursive: true, force: true, maxRetries: 3 })
  }
  const rest = await readdir(dataDir)
  if (rest.length) { io.log(`Left in ${dataDir}, because Kraflr did not create them: ${rest.join(', ')}`); return }
  await rmdir(dataDir).catch(() => {})
  if (basename(dirname(dataDir)) === 'Kraflr') await rmdir(dirname(dataDir)).catch(() => {})
}

export async function uninstall({ root, dataDir, purge, io = terminal, platform = process.platform, env = process.env }:
  { root: string; dataDir: string; purge: boolean; io?: Terminal; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }) {
  const home = installedRelease(root, platform)
  if (!home) throw new Error('kraflr uninstall works on a release installed on Linux or WSL2. This copy runs from a source folder, which Kraflr will not delete.')
  const commands = await ownCommands(root, env), folders = ['app', 'app.previous', 'app.new'].map((name) => join(home, name)).filter((path) => existsSync(path))
  await withStoppedRuntime(dataDir, async () => {
    io.log('This removes Kraflr Agent:')
    for (const path of [...folders, ...commands.map((command) => command.path)]) io.log('  ' + path)
    io.log(purge ? `\n--purge also permanently deletes every research panel and its files, your settings and your skills in ${dataDir}.\n${kept}`
      : `\nYour research data stays in ${dataDir}. Installing Kraflr again picks it up.`)
    const expected = purge ? 'delete everything' : 'uninstall'
    if ((await io.ask(`\nType "${expected}" to confirm: `)).trim() !== expected) { io.log('Nothing was removed.'); return }
    // Data first: if it cannot be removed, Kraflr is still installed to try again.
    if (purge) await purgeData(dataDir, io)
    for (const command of commands) await rm(command.path, { force: true })
    for (const folder of folders) await rm(folder, { recursive: true, force: true, maxRetries: 3 })
    await rmdir(home).catch(() => {})
    io.log('Kraflr Agent was removed.')
  })
}

export async function runMaintenance(command: 'delete' | 'upgrade' | 'uninstall', args: string[], paths: { root: string; dataDir: string }) {
  requireResearcher(command)
  if (command === 'delete') return deletePanels(paths.dataDir, args)
  if (command === 'upgrade') {
    if (args.length) throw new Error('Use kraflr upgrade, with no other words.')
    return upgrade(paths)
  }
  if (args.some((arg) => arg !== '--purge')) throw new Error('Use kraflr uninstall, or kraflr uninstall --purge to delete your research data too.')
  return uninstall({ ...paths, purge: args.includes('--purge') })
}
