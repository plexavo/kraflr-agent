import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../server/db.ts'
import { buildApp } from '../server/app.ts'
import { createResearchTeam } from '../server/research-team.ts'
import { publicRepository } from '../server/repository-checkout.ts'
import { readPinnedSource } from '../server/pinned-source.ts'
import { managedAgentPolicy } from '../server/agent-policy.ts'
import { emptyScope } from '../shared/research.ts'
import type { ResearchRun, ResearchLead } from '../shared/research-run.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

const exec = promisify(execFile)
const headers = { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' }
const hypothesis: ResearchLead = { kind: 'lead', title: 'Export ownership may be missing', explanation: 'The synthetic route returns an export without comparing its owner.',
  path: 'service.mjs', startLine: 1, endLine: 1, security: { hypothesis: 'The export route appears to omit an ownership check.',
    attackPath: 'A signed-in account can choose an export ID belonging to another account.', impact: 'The caller may retrieve another account’s private export.' } }
async function directory(t: test.TestContext) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'kraflr-product-'))
  t.after(async () => {
    const resolved = await realpath(root)
    if (/^kraflr-product-[^\\/]+$/.test(relative(base, resolved))) await rm(resolved, { recursive: true, force: true })
  })
  return root
}
function record(store: ReturnType<typeof openStore>, panelId: string, leads: ResearchLead[], endedAt = new Date().toISOString()) {
  const run: ResearchRun = { id: randomUUID(), panelId, parentId: randomUUID(), parentName: 'Synthetic parent', scopeVersion: 1,
    objective: 'Inspect synthetic source.', status: 'running', phase: 'Reviewing', startedAt: endedAt, endedAt: null,
    summary: '', tasks: [], leads: [], deadEnds: [], nextSteps: [] }
  store.startResearchRun(run)
  const completed = { ...run, status: 'completed' as const, endedAt, summary: 'Synthetic evidence recorded.', leads }
  store.saveResearchRun(completed)
  return completed
}
function parent(panelId: string): AgentTerminalInfo {
  return { id: randomUUID(), panelId, kind: 'cline', mode: 'cline-worker', label: 'Synthetic parent', scopeVersion: 1,
    startedAt: new Date().toISOString(), state: 'running', exitCode: null, chat: true, parent: true }
}
async function git(cwd: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
  const result = await exec('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { env: { ...env,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }, windowsHide: true })
  return result.stdout.trim()
}
async function source(root: string) {
  const repo = join(root, 'repo'); const workspace = join(root, 'workspace')
  await mkdir(repo); await mkdir(workspace)
  await writeFile(join(repo, 'service.mjs'), 'export const exportData = (records, id) => records[id];\n')
  await git(repo, ['init'])
  await git(repo, ['add', 'service.mjs'])
  await git(repo, ['-c', 'user.name=Kraflr QA', '-c', 'user.email=qa@example.test', 'commit', '-m', 'Synthetic source fixture'])
  return { repo, workspace, commit: await git(repo, ['rev-parse', 'HEAD']) }
}
async function settled(store: ReturnType<typeof openStore>, panelId: string, runId: string) {
  for (let attempt = 0; attempt < 100 && store.readResearchRun(panelId, runId).status === 'running'; attempt++) await delay(10)
  return store.readResearchRun(panelId, runId)
}

test('duplicate reports backfill into one stable lead, preserve aliases and decisions, and update in place', async (t) => {
  const root = await directory(t)
  const file = join(root, 'workspace.sqlite')
  let store = openStore(file)
  const panel = store.createPanel({ name: 'Deduplication fixture', type: 'source' })
  const other = store.createPanel({ name: 'Unrelated', type: 'source' })
  for (const id of [panel.id, other.id]) store.saveScope(id, 0, { ...emptyScope, repository: 'https://example.test/source', revision: 'v1' })
  const first = record(store, panel.id, [hypothesis], '2026-11-18T00:00:00Z')
  const second = record(store, panel.id, [{ ...hypothesis, explanation: 'An updated explanation of the same flaw.' }], '2026-11-18T00:01:00Z')
  assert.equal(store.listEvidence(panel.id, 0, 'lead').leads.length, 1)
  assert.equal(store.readEvidence(panel.id, `${second.id}:0`).id, `${first.id}:0`)
  assert.equal(store.readEvidence(panel.id, `${first.id}:0`).explanation, 'An updated explanation of the same flaw.')
  record(store, other.id, [{ ...hypothesis, id: `${first.id}:0`, explanation: 'Must remain in the other panel.' }])
  assert.equal(store.listEvidence(other.id, 0, 'lead').leads.length, 1)
  assert.notEqual(store.listEvidence(other.id, 0, 'lead').leads[0]!.id, `${first.id}:0`)
  const renamed = record(store, panel.id, [{ ...hypothesis, id: `${first.id}:0`, title: 'Refined export authorization hypothesis' }], '2026-11-18T00:02:00Z')
  assert.equal(store.listEvidence(panel.id, 0, 'lead').leads.length, 1)
  assert.equal(store.readEvidence(panel.id, `${renamed.id}:0`).title, 'Refined export authorization hypothesis')
  store.saveLeadReview(panel.id, `${second.id}:0`, { expectedVersion: 0, status: 'closed', tag: 'killed_lead', note: 'Caller authorization rules this out.', nextAction: '' })
  record(store, panel.id, [{ ...hypothesis, id: `${first.id}:0`, title: 'An agent must not rewrite the closed lead' }])
  assert.equal(store.readEvidence(panel.id, `${first.id}:0`).tag, 'killed_lead')
  assert.equal(store.readEvidence(panel.id, `${first.id}:0`).title, 'Refined export authorization hypothesis')
  store.close()
  const legacy = new DatabaseSync(file)
  const version = Number(legacy.prepare('PRAGMA user_version').get()!.user_version)
  // Rewinds past the evidence, checkout and agent-record migrations plus the six that follow them (per-panel running index, Claude kind,
  // severity on lead reviews, the advisory lead claim, the investigation stage, research journal and refusal log, and the coverage ledger).
  legacy.exec(`DROP TABLE agent_records; ALTER TABLE lead_reviews DROP COLUMN severity; ALTER TABLE scope_revisions DROP COLUMN roeReference; ALTER TABLE agent_sessions DROP COLUMN role; DROP TABLE repository_checkouts; DROP TABLE evidence_links; DROP TABLE evidence_items; DROP TABLE lead_claims; DROP TABLE panel_stages; DROP TABLE journal; DROP TABLE model_events; ALTER TABLE panels DROP COLUMN proofLevel; DROP TABLE coverage; PRAGMA user_version = ${version - 10}`)
  legacy.close()
  store = openStore(file)
  assert.equal(store.listEvidence(panel.id, 0).counts.killed_lead, 1)
  assert.equal(store.readEvidence(panel.id, `${second.id}:0`).reviews[0]?.note, 'Caller authorization rules this out.')
  assert.equal(store.readResearchRun(panel.id, second.id).leads[0]!.explanation, 'An updated explanation of the same flaw.')
  store.close()
})

test('a free research run accepts a plain answer without a repair turn and keeps the full text', async () => {
  const store = openStore(':memory:')
  const panel = store.createPanel({ name: 'Report repair', type: 'source' })
  store.saveScope(panel.id, 0, { ...emptyScope, repository: 'https://example.test/source', revision: 'v1' })
  const agent = parent(panel.id)
  let calls = 0
  const team = createResearchTeam(store, { list: () => [agent], async researchTurn(_panelId, _id, prompt) {
    calls++
    assert.doesNotMatch(prompt, /Do not do more research or use tools/)
    return 'I inspected service.mjs line 1 and found a possible export ownership issue. This full explanation must be retained.'
  } })
  const run = team.start(panel.id, 'Inspect the synthetic source.', randomUUID())
  const completed = await settled(store, panel.id, run.id)
  assert.equal(calls, 1, 'no repair turn is spent on a free run')
  assert.equal(completed.status, 'completed')
  assert.match(completed.fullReply ?? '', /full explanation must be retained/)
  assert.doesNotMatch(completed.fullReply ?? '', /Structured report repair/)
  assert.equal(completed.reportWarning, undefined)
  await team.close(); store.close()
})

test('an interrupted report retains partial parent text without fabricating evidence', async () => {
  const store = openStore(':memory:')
  const panel = store.createPanel({ name: 'Partial report', type: 'source' })
  store.saveScope(panel.id, 0, { ...emptyScope, repository: 'https://example.test/source', revision: 'v1' })
  const agent = parent(panel.id)
  const team = createResearchTeam(store, { list: () => [agent], async researchTurn() {
    throw Object.assign(new Error('Synthetic provider failure'), { partialReply: 'I prepared the Dockerfile, but have not completed or verified the test.' })
  } })
  const run = team.start(panel.id, 'Prepare an owned synthetic test.', randomUUID())
  const failed = await settled(store, panel.id, run.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.fullReply ?? '', /have not completed or verified the test/)
  assert.equal(store.listEvidence(panel.id, 0).leads.length, 0)
  await team.close(); store.close()
})

test('source preparation records the Git revision automatically and refuses a changed checkout', async (t) => {
  const root = await directory(t)
  const { repo, workspace, commit } = await source(root)
  const store = openStore(':memory:')
  const app = buildApp(store, 4317)
  t.after(() => app.close())
  const panel = store.createPanel({ name: 'Automatic source', type: 'source' })
  const { revision: _revision, ...scope } = { ...emptyScope, targetName: 'Synthetic source', repository: repo, workspacePath: workspace }
  const saved = await app.inject({ method: 'PUT', url: `/api/panels/${panel.id}/scope`, headers, payload: { expectedVersion: 0, scope } })
  assert.equal(saved.statusCode, 200, saved.body)
  const prepared = await app.inject({ method: 'POST', url: `/api/panels/${panel.id}/checkout`, headers, payload: {} })
  assert.equal(prepared.statusCode, 200, prepared.body)
  assert.equal(store.readPanel(panel.id).checkout?.commit, commit)
  const effective = store.readSourceScope(panel.id, 1)
  const excerpt = await readPinnedSource(effective, { scopeVersion: 1, path: 'service.mjs', startLine: 1, endLine: 1, model: '', objective: '' })
  assert.equal(excerpt.commit, commit)
  assert.match(managedAgentPolicy(effective, workspace).policies.map((item) => item.resource).join(' '), /edit:/)
  await writeFile(join(repo, 'service.mjs'), 'changed source\n')
  assert.equal((await app.inject({ method: 'POST', url: `/api/panels/${panel.id}/checkout`, headers, payload: {} })).statusCode, 409)
  await git(repo, ['add', 'service.mjs'])
  await git(repo, ['-c', 'user.name=Kraflr QA', '-c', 'user.email=qa@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Changed synthetic revision'])
  const earlier = store.createPanel({ name: 'Earlier pinned revision', type: 'source' })
  store.saveScope(earlier.id, 0, { ...emptyScope, repository: repo, revision: commit, workspacePath: workspace })
  const wrongHead = await app.inject({ method: 'POST', url: `/api/panels/${earlier.id}/checkout`, headers, payload: {} })
  assert.equal(wrongHead.statusCode, 409)
  assert.match(wrongHead.json().message, /checked-out commit differs/)
  assert.equal(store.readPanel(earlier.id).checkout, undefined)
  for (const bad of ['file:///C:/private', 'https://user:secret@github.com/a/b', 'https://127.0.0.1/a/b', 'https://github.com/a/b?token=secret']) assert.equal(publicRepository(bad), undefined)
  assert.equal(publicRepository('https://github.com/octocat/Hello-World.git'), 'https://github.com/octocat/Hello-World.git')
})
