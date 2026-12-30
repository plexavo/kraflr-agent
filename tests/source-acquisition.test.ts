import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { openStore } from '../server/db.ts'
import { createRepositoryCheckouts } from '../server/repository-checkout.ts'
import { readPinnedSource } from '../server/pinned-source.ts'
import { agentContext } from '../server/agent-context.ts'
import { installMethodology } from '../server/methodology.ts'
import { recordCoverage, recordJournal } from '../cli/journal-commands.ts'
import { recordLead } from '../cli/agent-lead.ts'
import { kickoffPrompt } from '../shared/kickoff-prompt.ts'
import { unrestrictedClone } from '../shared/source-acquisition.ts'
import { emptyScope } from '../shared/research.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

const execute = promisify(execFile)
const git = async (cwd: string, ...args: string[]) => (await execute('git', ['-C', cwd, '-c', 'user.name=Kraflr QA', '-c', 'user.email=qa@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args])).stdout.trim()
const address = 'https://github.com/example/big-project'

/** A local stand-in for a remote repository that allows partial clones, with a small history. */
async function origin(root: string) {
  const path = join(root, 'origin')
  await mkdir(join(path, 'core'), { recursive: true }); await mkdir(join(path, 'ui'))
  await git(path, 'init', '-q', '-b', 'main')
  await git(path, 'config', 'uploadpack.allowFilter', 'true')
  await writeFile(join(path, 'core', 'parse.c'), 'int parse(char *p) { return 0; }\n')
  await writeFile(join(path, 'ui', 'view.c'), 'int view(void) { return 0; }\n')
  await writeFile(join(path, 'README'), 'synthetic\n')
  await git(path, 'add', '-A'); await git(path, 'commit', '-qm', 'Initial import')
  await writeFile(join(path, 'core', 'parse.c'), 'int parse(char *p) { return p ? 0 : -1; }\n')
  await git(path, 'commit', '-qam', 'Fix security bug: null pointer in parser')
  return path
}

async function setup(t: import('node:test').TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kraflr-source-')))
  const workspace = join(root, 'workspace'); await mkdir(workspace)
  const store = openStore(':memory:')
  const created = store.createPanel({ name: 'Web Kit / hunt', type: 'source' })
  const panel = store.saveScope(created.id, 0, { ...emptyScope, targetName: 'Big', repository: address, accessMode: 'read_only', workspacePath: workspace })
  const agent: AgentTerminalInfo = { id: randomUUID(), panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent', parent: true, state: 'running', chat: true, scopeVersion: 1, startedAt: 'now', exitCode: null }
  const checkouts = createRepositoryCheckouts(store)
  t.after(async () => { await checkouts.close(); store.close(); await rm(root, { recursive: true, force: true }) })
  return { root, workspace, store, panel, agent, checkouts }
}

/** What an agent does: a shallow, partial, sparse clone, with the origin then spelled as the scope spells it. */
async function clone(from: string, to: string) {
  await execute('git', ['clone', '-q', '-c', 'core.autocrlf=false', '--depth', '1', '--filter=blob:none', '--sparse', pathToFileURL(from).href, to])
  return async (...args: string[]) => git(to, ...args)
}

const lead = { title: 'Unchecked length in parser', path: 'core/parse.c', lines: '1', plain: 'A crafted file can make the parser read past the end of its buffer and crash the program.', why: 'The length is used before it is checked.', hypothesis: 'The parser trusts a caller length.', attack: 'Anyone who can supply a file.', impact: 'Memory contents can be read.' }
const review = { 'looked-for': 'Security fixes in the parser folder', found: 'One fix adds a null check in parse(); the sibling view() path has no such check and needs reading.' }

test('a remote source panel reserves a clone folder, tells agents to fetch in pieces and clones nothing itself', async (t) => {
  const { workspace, store, panel, checkouts } = await setup(t)
  const folder = panel.scopeHistory[0]!.sourceFolder!
  assert.equal(folder, join(workspace, 'kraflr-clones', `web-kit-hunt-${panel.id.slice(0, 8)}`, 'example-big-project'))
  const prepared = await checkouts.prepare(panel.id)
  assert.equal(prepared.checkout, undefined)
  const text = agentContext(store.readPanel(panel.id)).text
  assert.match(text, /## Getting the source \(set by Kraflr; it cannot be changed\)/); assert.match(text, /--depth 1 --filter=blob:none --sparse https:\/\/github\.com\/example\/big-project/)
  assert.match(text, /## Git history/); assert.doesNotMatch(text, /ask Kraflr to prepare/)
  assert.ok(!text.includes('clone -c core.autocrlf=false --depth 1 --filter=blob:none --sparse https://github.com/example/big-project "' + folder) || !folder.includes('\\'), 'commands use forward slashes')
  for (const depth of ['quick', 'standard', 'deep'] as const) {
    const prompt = kickoffPrompt(store.readPanel(panel.id), depth)
    assert.match(prompt, /Fetch it yourself, in pieces/); assert.match(prompt, /History: fetch/); assert.match(prompt, /history_review/)
  }
  const session = join(workspace, 'session'); await mkdir(session)
  assert.match(await installMethodology(process.cwd(), session, true), /kraflr-source-review\/SKILL\.md/)
})

test('work is recorded only on a registered clone, and claims only after the history was really read', async (t) => {
  const { root, store, panel, agent, checkouts } = await setup(t)
  const folder = panel.scopeHistory[0]!.sourceFolder!
  const observation = { what: 'parse() dereferences its argument', where: 'core/parse.c', how: 'read the file' }
  assert.throws(() => recordJournal(store, agent, 'observation', observation), /Get the source first/)
  assert.throws(() => recordCoverage(store, agent, { surface: 'parser', risk: 'memory safety', outcome: 'needs_follow_up' }), /Get the source first/)
  assert.throws(() => recordLead(store, agent, lead), /Get the source first/)
  await checkouts.prepare(panel.id)
  await assert.rejects(checkouts.register(panel.id), /There is no clone/)

  const from = await origin(root), run = await clone(from, folder)
  await assert.rejects(checkouts.register(panel.id), /not from the repository in scope/)
  await run('sparse-checkout', 'set', 'core')
  await run('remote', 'set-url', 'origin', address + '.git')
  await writeFile(join(folder, 'notes.txt'), 'scratch')
  await assert.rejects(checkouts.register(panel.id), /changed or untracked files/)
  await rm(join(folder, 'notes.txt'))
  const registered = await checkouts.register(panel.id)
  assert.equal(registered.files, 3); assert.equal(registered.checkedOut, 2); assert.equal(registered.shallow, true)
  assert.equal(store.readPanel(panel.id).checkout?.path, folder)

  // Evidence can be quoted from what was fetched, at the pinned commit.
  const excerpt = await readPinnedSource(store.readSourceScope(panel.id, 1), { scopeVersion: 1, path: 'core/parse.c', startLine: 1, endLine: 1, model: '', objective: '' })
  assert.equal(excerpt.commit, registered.commit)
  assert.equal(recordJournal(store, agent, 'observation', observation).recorded, true)
  assert.throws(() => recordLead(store, agent, lead), /Review the git history first/)

  // One commit of history is not a history review.
  await assert.rejects(checkouts.verifyHistory(panel.id, [registered.commit]), /Only 1 commit of history/)
  await run('remote', 'set-url', 'origin', pathToFileURL(from).href)
  await run('fetch', '-q', '--unshallow', 'origin')
  await run('remote', 'set-url', 'origin', address)
  await assert.rejects(checkouts.verifyHistory(panel.id, ['deadbeef']), /is not a commit/)
  const earlier = await run('log', '-1', '--format=%h', '--grep=security')
  const verified = await checkouts.verifyHistory(panel.id, [earlier])
  assert.equal(verified.depth, 2)
  recordJournal(store, agent, 'history_review', { ...review, commits: verified.commits })
  assert.equal(recordLead(store, agent, { ...lead, lines: '1' }).recorded, true)

  // Widening keeps the pinned commit, and a new scope revision picks up the same clone without downloading again.
  await run('remote', 'set-url', 'origin', pathToFileURL(from).href)
  await run('sparse-checkout', 'add', 'ui')
  await run('remote', 'set-url', 'origin', address)
  assert.equal((await checkouts.register(panel.id)).checkedOut, 3)
  const next = store.saveScope(panel.id, 1, { ...emptyScope, targetName: 'Big', repository: address, accessMode: 'read_only', restrictions: 'Parser only', workspacePath: panel.scopeHistory[0]!.workspacePath })
  assert.equal(next.scopeHistory[0]!.sourceFolder, folder)
  assert.equal((await checkouts.prepare(panel.id)).checkout?.path, folder)
})

test('a very large repository is not accepted as one full checkout', async (t) => {
  const { root, panel, checkouts } = await setup(t)
  const from = join(root, 'huge'); await mkdir(from)
  await git(from, 'init', '-q', '-b', 'main'); await git(from, 'config', 'uploadpack.allowFilter', 'true')
  const stream = ['blob', 'mark :1', 'data 2', 'x', '', 'commit refs/heads/main', 'committer QA <qa@example.test> 1700000000 +0000', 'data 4', 'all', '',
    ...Array.from({ length: 20_001 }, (_, index) => `M 100644 :1 src/f${index}`), ''].join('\n')
  await new Promise<void>((done, fail) => {
    const child = execFile('git', ['-C', from, 'fast-import', '--quiet'], (error) => error ? fail(error) : done())
    child.stdin!.end(stream)
  })
  await checkouts.prepare(panel.id)
  const folder = panel.scopeHistory[0]!.sourceFolder!, run = await clone(from, folder)
  await run('remote', 'set-url', 'origin', address)
  assert.equal((await checkouts.register(panel.id)).checkedOut, 0)
  await run('remote', 'set-url', 'origin', pathToFileURL(from).href)
  await run('sparse-checkout', 'disable')
  await run('remote', 'set-url', 'origin', address)
  await assert.rejects(checkouts.register(panel.id), /all of them are checked out/)
})

test('the hooks stop a full clone of the reviewed repository and nothing else', () => {
  for (const command of [`git clone ${address}`, `git clone --depth 1 ${address}.git dir`, 'gh repo clone example/big-project', `cd x && git -c a=b clone git@github.com:example/big-project.git`]) {
    assert.equal(unrestrictedClone(command, address), true, command)
  }
  for (const command of [`git clone -c core.autocrlf=false --depth 1 --filter=blob:none --sparse ${address} "d"`, `git clone --depth 1 \\\n  --filter=blob:none --sparse ${address} d`,
    'git clone https://github.com/other/tool', `git -C d log --grep=clone`, `curl ${address}`]) {
    assert.equal(unrestrictedClone(command, address), false, command)
  }
})
