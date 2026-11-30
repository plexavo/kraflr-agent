import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../server/db.ts'
import { emptyScope } from '../shared/research.ts'
import { launcher } from '../cli/commands.ts'
import { address, RpcClient } from '../cli/ipc.ts'
import { panelTable } from '../cli/panels.ts'
import { deletePanels, isNewer, latestVersion, ownCommands, requireResearcher, uninstall, upgrade, withStoppedRuntime, type Terminal } from '../cli/maintenance.ts'

const cli = join(import.meta.dirname, '..', 'bin', 'kraflr.mjs')

async function folder(t: TestContext) {
  const path = await mkdtemp(join(await realpath(tmpdir()), 'kraflr-maintenance-'))
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 5 }))
  return path
}
function answering(answer: string) {
  const lines: string[] = []
  const io: Terminal = { async ask() { return answer }, log(text) { lines.push(text) } }
  return { io, output: () => lines.join('\n') }
}
async function put(path: string, text = 'x') { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text) }

/** A panel with a row in every kind of table a normal research run fills, plus its files. */
async function seed(dataDir: string, workspace: string, name: string) {
  await mkdir(workspace, { recursive: true })
  const store = openStore(join(dataDir, 'kraflr.sqlite'))
  const panel = store.createPanel({ name, type: 'source' }), session = randomUUID(), now = new Date().toISOString()
  store.saveScope(panel.id, 0, { ...emptyScope, targetName: name, repository: 'https://example.test/repo', revision: 'v1', workspacePath: workspace, accessMode: 'read_only' })
  store.saveAgentSession({ id: session, panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent', startedAt: now, scopeVersion: 1, nativeId: null, role: 'parent' })
  const run = { id: randomUUID(), panelId: panel.id, parentId: session, parentName: 'Parent', scopeVersion: 1, objective: 'Check', status: 'running' as const, phase: 'Started', startedAt: now, endedAt: '', tasks: [],
    leads: [{ kind: 'lead' as const, title: 'Export check missing', path: 'a.ts', startLine: 1, endLine: 2, why: 'No owner check.', hypothesis: 'Any user can export.', attack: 'A signed-in user calls it.', impact: 'Reads other records.' }], deadEnds: [], nextSteps: [] }
  store.startResearchRun(run as never)
  store.saveResearchRun({ ...run, status: 'completed', endedAt: now } as never)
  const lead = store.listEvidence(panel.id, 0).leads[0]!
  store.saveLeadReview(panel.id, lead.id, { expectedVersion: 0, status: 'open', tag: 'lead', note: 'Look again.', nextAction: '' })
  store.close()
  const files = [join(dataDir, 'agent-terminals', session, 'AGENTS.md'), join(dataDir, 'agent-terminals', 'claude-' + panel.id, 'notes'),
    join(dataDir, 'traffic', panel.id + '.jsonl'), join(dataDir, 'traffic', panel.id + '.jsonl.1'), join(dataDir, 'maps', panel.id + '.md'),
    join(workspace, '.kraflr', panel.id, 'source-1', 'a.ts')]
  for (const file of files) await put(file)
  return { id: panel.id, files }
}

/** Panel IDs still referenced anywhere in the database. */
function referenced(dataDir: string) {
  const database = new DatabaseSync(join(dataDir, 'kraflr.sqlite')), found = new Map<string, string[]>()
  for (const { name } of database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]) {
    const column = name === 'panels' ? 'id' : database.prepare(`PRAGMA table_info("${name}")`).all().some((item) => item.name === 'panelId') ? 'panelId' : undefined
    if (column) for (const row of database.prepare(`SELECT DISTINCT ${column} AS id FROM "${name}"`).all()) found.set(String(row.id), [...found.get(String(row.id)) ?? [], name])
  }
  assert.equal(database.prepare('PRAGMA foreign_key_check').all().length, 0)
  database.close()
  return found
}

test('deleting one panel removes its rows and files and nothing else', async (t) => {
  const temp = await folder(t), data = join(temp, 'data'), workspace = join(temp, 'work')
  await mkdir(data)
  const doomed = await seed(data, workspace, 'Doomed panel'), safe = await seed(data, workspace, 'Safe panel')
  const report = join(workspace, 'report.md')
  await put(report)
  for (const table of ['scope_revisions', 'agent_sessions', 'agent_parents', 'research_runs', 'evidence_items', 'evidence_links', 'lead_reviews']) assert.ok(referenced(data).get(doomed.id)!.includes(table), table)
  const kept = referenced(data).get(safe.id)

  const refused = answering('doomed')
  await deletePanels(data, ['Doomed panel'], refused.io)
  assert.match(refused.output(), /Nothing was deleted/)
  assert.ok(referenced(data).has(doomed.id) && doomed.files.every((file) => existsSync(file)))

  await deletePanels(data, ['Doomed panel'], answering('Doomed panel').io)
  assert.equal(referenced(data).get(doomed.id), undefined)
  assert.deepEqual(referenced(data).get(safe.id), kept)
  assert.deepEqual(doomed.files.filter((file) => existsSync(file)), [])
  assert.ok(safe.files.every((file) => existsSync(file)) && existsSync(report))
})

test('delete asks for an exact target and explains ambiguous or unknown names', async (t) => {
  const temp = await folder(t), data = join(temp, 'data')
  await mkdir(data)
  const first = await seed(data, join(temp, 'one'), 'Twin'), second = await seed(data, join(temp, 'two'), 'Twin')
  const io = answering('Twin').io
  await assert.rejects(deletePanels(data, [], io), /Use kraflr delete/)
  await assert.rejects(deletePanels(data, ['My', 'panel'], io), /quotes/)
  await assert.rejects(deletePanels(data, ['Missing'], io), /No research panel/)
  await assert.rejects(deletePanels(data, ['all'], io), /No research panel/)
  await assert.rejects(deletePanels(data, ['Twin'], io), (error: Error) => error.message.includes(first.id) && error.message.includes(second.id))
  assert.equal(referenced(data).size, 2)
  await deletePanels(data, [second.id], io)
  assert.deepEqual([...referenced(data).keys()], [first.id])
  await assert.rejects(deletePanels(join(temp, 'nothing'), ['Twin'], io), /No saved research/)
})

test('delete all panels keeps settings and skills', async (t) => {
  const temp = await folder(t), data = join(temp, 'data')
  await mkdir(data)
  const panels = [await seed(data, join(temp, 'one'), 'One'), await seed(data, join(temp, 'two'), 'Two')]
  await put(join(data, 'settings.json'), '{}'); await put(join(data, 'skills', 'mine.md'))
  await deletePanels(data, ['all', 'panels'], answering('yes').io)
  assert.equal(referenced(data).size, 2)
  await deletePanels(data, ['all', 'panels'], answering('delete all').io)
  assert.equal(referenced(data).size, 0)
  assert.deepEqual(panels.flatMap((panel) => panel.files).filter((file) => existsSync(file)), [])
  assert.ok(existsSync(join(data, 'settings.json')) && existsSync(join(data, 'skills', 'mine.md')) && !existsSync(join(data, 'agent-terminals')))
})

test('an idle runtime is stopped before the data folder is changed', async (t) => {
  const temp = await folder(t), data = join(temp, 'data')
  await mkdir(data)
  const panel = await seed(data, join(temp, 'work'), 'Live')
  const child = spawn(process.execPath, [cli, '--core', '--data-dir', data], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  let errors = ''; child.stderr?.on('data', (text) => { errors = (errors + text).slice(-8000) })
  const exited = new Promise<void>((done) => child.once('exit', () => done()))
  t.after(async () => { if (child.exitCode === null) { child.kill(); await exited } })
  let ready = false
  for (const deadline = Date.now() + 30_000; !ready && Date.now() < deadline && child.exitCode === null; await delay(50)) {
    let rpc: RpcClient | undefined
    try { rpc = new RpcClient(await address(data)); await rpc.call('ping', {}, 500); ready = true } catch {} finally { rpc?.close() }
  }
  assert.ok(ready, 'Runtime must start: ' + errors)
  await deletePanels(data, ['Live'], answering('Live').io)
  await exited
  assert.equal(referenced(data).has(panel.id), false)
  // The folder is free again afterwards.
  await withStoppedRuntime(data, async () => {})
})

test('agent sessions and scripts cannot delete, upgrade or uninstall', async (t) => {
  assert.throws(() => requireResearcher('delete', { KRAFLR_AGENT_ID: 'agent' }, true), /agent session/)
  assert.throws(() => requireResearcher('uninstall', {}, false), /interactive terminal/)
  requireResearcher('delete', {}, true)
  const data = join(await folder(t), 'data')
  const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, [cli, '--data-dir', data, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.match(run(['delete', 'all', 'panels'], { KRAFLR_AGENT_ID: 'agent' }).stderr, /agent session/)
  assert.match(run(['uninstall', '--purge'], { KRAFLR_AGENT_ID: '', KRAFLR_AGENT_TOKEN: '', KRAFLR_SOCKET: '' }).stderr, /interactive terminal/)
})

test('version flags print the package version', async () => {
  const { version } = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  for (const flag of ['--version', '-v', 'version']) {
    const result = spawnSync(process.execPath, [cli, flag], { encoding: 'utf8' })
    assert.equal(result.stdout.trim(), version, result.stderr)
  }
})

test('the panel table counts sessions and strips control characters', () => {
  const panel = { id: 'p', name: 'Shop\u001b[31m', type: 'web' as const, updatedAt: '2026-11-30T10:00:00.000Z' }
  const table = panelTable([panel as never], [{ panelId: 'p', state: 'running' }, { panelId: 'p', state: 'offline' }] as never)
  assert.doesNotMatch(table, /\u001b/)
  assert.match(table, /Web\s+2\s+1\s+2026-11-30\s+p/)
  assert.match(panelTable([], []), /No research panels/)
})

/** The layout install.sh leaves behind. */
async function release(temp: string) {
  const home = join(temp, 'share', 'kraflr'), app = join(home, 'app'), bin = join(temp, 'bin')
  await put(join(app, 'runtime', 'bin', 'node')); await put(join(app, 'bin', 'kraflr.mjs')); await put(join(app, 'package.json'), '{"version":"1.4.0"}')
  await put(join(home, 'app.previous', 'old'))
  await put(join(bin, 'kraflr'), launcher(join(app, 'runtime', 'bin', 'node'), join(app, 'bin', 'kraflr.mjs'), false))
  return { home, app, bin, env: { KRAFLR_BIN_DIR: bin, PATH: '' } }
}
const github = (version: string, script = '#!/bin/sh\nmain() { :; }\nmain "$@"\n') => (async (url: string) => url.endsWith('/releases/latest')
  ? new Response(null, { status: 302, headers: { location: `https://github.com/plexavo/kraflr-agent/releases/tag/v${version}` } })
  : new Response(script)) as unknown as typeof fetch

test('uninstall removes only the installed app and its own command, keeping data unless purged', async (t) => {
  const temp = await folder(t), { home, app, bin, env } = await release(temp), data = join(temp, 'state', 'Kraflr', 'data')
  await mkdir(data, { recursive: true })
  const panel = await seed(data, join(temp, 'work'), 'Kept'), neighbour = join(home, 'unrelated.txt')
  await put(neighbour)
  const foreign = join(temp, 'other', 'kraflr')
  await put(foreign, '#!/bin/sh\nexec node /elsewhere/bin/kraflr.mjs "$@"\n')
  assert.deepEqual((await ownCommands(app, { ...env, PATH: dirname(foreign) })).map((item) => item.path), [join(bin, 'kraflr')])
  const options = { root: app, dataDir: data, platform: 'linux' as const, env }
  const source = join(temp, 'checkout')
  await put(join(source, 'bin', 'kraflr.mjs'))
  await assert.rejects(uninstall({ ...options, root: source, purge: false, io: answering('uninstall').io }), /source folder/)
  assert.ok(existsSync(source))
  await uninstall({ ...options, purge: true, io: answering('uninstall').io })
  assert.ok(existsSync(app) && existsSync(data))
  await uninstall({ ...options, purge: false, io: answering('uninstall').io })
  assert.deepEqual([app, join(home, 'app.previous'), join(bin, 'kraflr')].filter((path) => existsSync(path)), [])
  assert.ok(existsSync(neighbour) && existsSync(foreign) && referenced(data).has(panel.id))
})

test('uninstall --purge deletes research data but not files Kraflr did not create', async (t) => {
  const temp = await folder(t), { home, app, env } = await release(temp), data = join(temp, 'state', 'Kraflr', 'data')
  await mkdir(data, { recursive: true })
  const panel = await seed(data, join(temp, 'work'), 'Gone')
  await put(join(data, 'settings.json'), '{}'); await put(join(data, 'my-own-notes.txt'))
  const { io, output } = answering('delete everything')
  await uninstall({ root: app, dataDir: data, purge: true, platform: 'linux', env, io })
  assert.deepEqual([...panel.files, join(data, 'kraflr.sqlite'), join(data, 'settings.json'), app, home].filter((path) => existsSync(path)), [])
  assert.ok(existsSync(join(data, 'my-own-notes.txt')))
  assert.match(output(), /my-own-notes\.txt/)
})

test('upgrade installs only a newer release, into the same folders', async (t) => {
  assert.ok(isNewer('1.10.0', '1.9.9') && !isNewer('1.4.0', '1.4.0') && !isNewer('1.3.9', '1.4.0'))
  assert.equal(await latestVersion(github('2.0.1')), '2.0.1')
  await assert.rejects(latestVersion((async () => new Response(null, { status: 500 })) as unknown as typeof fetch), /latest release/)
  const temp = await folder(t), { home, app, bin, env } = await release(temp), data = join(temp, 'data')
  const installs: NodeJS.ProcessEnv[] = []
  const options = { root: app, dataDir: data, platform: 'linux' as const, env, install: async (_script: string, given: NodeJS.ProcessEnv) => { installs.push(given); return true } }
  const same = answering('')
  await upgrade({ ...options, io: same.io, fetcher: github('1.4.0') })
  assert.match(same.output(), /up to date/)
  await assert.rejects(upgrade({ ...options, io: same.io, fetcher: github('1.5.0', '#!/bin/sh\nmain() {') }), /Nothing was changed/)
  assert.equal(installs.length, 0)
  await upgrade({ ...options, io: same.io, fetcher: github('1.5.0') })
  assert.deepEqual([installs[0]!.KRAFLR_VERSION, installs[0]!.KRAFLR_INSTALL_DIR, installs[0]!.KRAFLR_BIN_DIR], ['1.5.0', home, bin])
  await assert.rejects(upgrade({ ...options, io: same.io, fetcher: github('1.5.0'), install: async () => false }), /did not finish/)
  await assert.rejects(upgrade({ ...options, platform: 'win32', io: same.io, fetcher: github('1.5.0') }), /git pull/)
})
