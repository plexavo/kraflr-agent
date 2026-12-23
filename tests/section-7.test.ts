import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { openStore } from '../server/db.ts'
import { agentResume, recordJournal, requestStage } from '../cli/journal-commands.ts'
import { buildContextPack, packDigest } from '../server/context-pack.ts'
import { adoptionGraceMs, createRecordingReminders } from '../cli/recording.ts'
import { backupWorkspace } from '../cli/backup.ts'
import { methodology, repoRoot } from '../server/methodology.ts'
import { scratchFile } from '../cli/scratch-file.ts'
import { emptyScope } from '../shared/research.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

/**
 * The §7 test plan from the December brief, for the behaviours that had no automated cover: process restart, resume after a
 * model swap, anomalies and opportunities not disturbing the state, backup/restore, the pack version and hash on the session
 * record, and the adoption warning. Tests 4, 5, 6, 8 and 9 are already covered in method-enforcement.test.ts. Everything here
 * is synthetic; no target is contacted.
 */

async function fileWorkspace(name: string) {
  const base = await realpath(tmpdir()), folder = await mkdtemp(join(base, `kraflr-s7-${name}-`)), file = join(folder, 'kraflr.sqlite')
  const store = openStore(file)
  const panel = store.createPanel({ name, type: 'web' })
  store.saveScope(panel.id, 0, { ...emptyScope, targetName: 'Synthetic', webTargets: 'https://app.example.test', notes: 'Synthetic lab.', accessMode: 'read_write' })
  const agent: AgentTerminalInfo = { id: randomUUID(), panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent',
    state: 'running', chat: true, parent: true, promptReady: true, startedAt: 'now', scopeVersion: 1, exitCode: null, model: 'claude-opus-5' }
  return { store, panel, agent, folder, file }
}

const profile = { component: 'Report export', purpose: 'Lets a signed-in user download a CSV of the reports they own.',
  fact: 'The route is registered behind requireSession|routes/api.py:84', unknown: 'Whether an admin token takes a different path' }
const hypothesis = { claim: 'The export route does not filter by owner, so any signed-in user can export any account.',
  observations: 'A 200 with another account’s CSV', alternatives: 'Account 7 is a shared demo account',
  'expected-if-true': 'A second ordinary user also receives account 7’s CSV.', 'expected-if-alternative': 'The second user receives 403.',
  test: 'Sign in as a second ordinary user, confirm via /api/me, then request the same id.', 'evidence-needed': 'The /api/me and export responses.' }
const anomaly = { what: 'The export route returned 200 for an id belonging to another account.',
  unexpected: 'The profile says the service layer filters every query by owner.',
  explanations: ['The ownership filter is missing on the export', 'Account 7 is a shared demo account'],
  relevance: 'Any signed-in user could read another account’s customer data.', confidence: 'medium',
  'next-question': 'Which account does this cookie authenticate as?' }

test('§7.1 a process restart keeps the stage, the records and the next action intact', async () => {
  const { store, panel, agent, folder, file } = await fileWorkspace('restart')
  try {
    requestStage(store, agent, { stage: 'INVESTIGATE', reason: 'The profile is written; testing the ownership check now.' })
    recordJournal(store, agent, 'application_profile', profile)
    recordJournal(store, agent, 'hypothesis', hypothesis)
    const before = buildContextPack(store, panel.id)
    const digestBefore = packDigest(before)
    store.close()

    const reopened = openStore(file)
    try {
      assert.equal(reopened.readStage(panel.id).stage, 'INVESTIGATE', 'the stage survives the restart')
      assert.equal(reopened.journalCounts(panel.id).total, 2, 'the records survive the restart')
      const after = buildContextPack(reopened, panel.id)
      assert.equal(packDigest(after), digestBefore, 'the compiled state is identical after a restart')
      assert.match(after.nextAction, /Run the test that separates hypothesis hyp-/, 'the next action is recomputed the same')
    } finally { reopened.close() }
  } finally { try { store.close() } catch { /* already closed */ } await rm(folder, { recursive: true, force: true }) }
})

test('§7.2 after a model swap, resume reproduces the state without asking for it again', async () => {
  const { store, panel, agent, folder } = await fileWorkspace('resume')
  try {
    recordJournal(store, agent, 'application_profile', profile)
    recordJournal(store, agent, 'hypothesis', hypothesis)
    // A different session on a different adapter and model picks the work up.
    const swapped: AgentTerminalInfo = { ...agent, id: randomUUID(), label: 'Child', parent: false, kind: 'cline', model: 'gpt-5' }
    const resumed = agentResume(store, swapped, {})
    assert.equal(resumed.digest, packDigest(buildContextPack(store, panel.id, '', 'full')), 'resume is the compiled record, not the conversation')
    assert.match(resumed.markdown, /does not filter by owner/, 'the open hypothesis is handed over')
    assert.match(resumed.markdown, /stage \*\*Investigating\*\*|## What the application is/, 'the state is reproduced for the new session')
  } finally { try { store.close() } catch { /* already closed */ } await rm(folder, { recursive: true, force: true }) }
})

test('§7.3 an anomaly is stored, not promoted to a lead or a finding', async () => {
  const { store, panel, agent, folder } = await fileWorkspace('anomaly')
  try {
    const saved = recordJournal(store, agent, 'anomaly', anomaly)
    assert.match(saved.id, /^anom-/)
    assert.equal(store.readJournal(panel.id, saved.id)!.type, 'anomaly')
    const evidence = store.listEvidence(panel.id, 0)
    assert.deepEqual({ lead: evidence.counts.lead, finding: evidence.counts.finding, killed: evidence.counts.killed_lead },
      { lead: 0, finding: 0, killed: 0 }, 'recording an anomaly creates no lead and no finding')
  } finally { try { store.close() } catch { /* already closed */ } await rm(folder, { recursive: true, force: true }) }
})

test('§7.7 capturing an opportunity does not change the active investigation', async () => {
  const { store, panel, agent, folder } = await fileWorkspace('opportunity')
  try {
    requestStage(store, agent, { stage: 'INVESTIGATE', reason: 'Testing the ownership check now.' })
    recordJournal(store, agent, 'application_profile', profile)
    recordJournal(store, agent, 'hypothesis', hypothesis)
    const stageBefore = store.readStage(panel.id).stage
    const nextBefore = buildContextPack(store, panel.id).nextAction

    recordJournal(store, agent, 'opportunity', { what: 'An unauthenticated /metrics endpoint is exposed.',
      where: 'GET /metrics', why: 'Worth a look later, but not what this hypothesis is about.' })

    assert.equal(store.readStage(panel.id).stage, stageBefore, 'the stage does not move')
    assert.equal(buildContextPack(store, panel.id).nextAction, nextBefore, 'the next action still points at the open hypothesis')
    assert.equal(store.listEvidence(panel.id, 0).counts.lead, 0, 'an opportunity is not a lead')
  } finally { try { store.close() } catch { /* already closed */ } await rm(folder, { recursive: true, force: true }) }
})

test('§7.10 a backup is a consistent snapshot that reopens with the records intact', async () => {
  const { store, panel, agent, folder } = await fileWorkspace('backup')
  try {
    requestStage(store, agent, { stage: 'INVESTIGATE', reason: 'Testing the ownership check now.' })
    recordJournal(store, agent, 'application_profile', profile)
    recordJournal(store, agent, 'hypothesis', hypothesis)
    store.close()

    const result = backupWorkspace(folder, 'test')
    assert.ok(result.bytes > 0, 'the snapshot has content')

    // Restoring is a file move the researcher does; opening the snapshot directly proves it carries the records and schema.
    const restored = openStore(result.database)
    try {
      assert.equal(restored.listPanels().length, 1, 'the research is in the backup')
      assert.equal(restored.readStage(panel.id).stage, 'INVESTIGATE', 'the stage is in the backup')
      assert.equal(restored.journalCounts(panel.id).total, 2, 'the records are in the backup')
    } finally { restored.close() }
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('§7.11 the methodology pack version and hash are recorded on the session', async () => {
  const { store, panel, folder } = await fileWorkspace('pack')
  try {
    const pack = await methodology(repoRoot)
    assert.ok(pack && pack.version >= 1 && /^[0-9a-f]{6,}$/.test(pack.hash), 'there is a pack with a version and a hash')
    const id = randomUUID()
    store.saveAgentSession({ id, panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent',
      startedAt: new Date().toISOString(), scopeVersion: 1, nativeId: 'pty:abc', role: 'parent' })
    store.recordSessionPack(panel.id, id, String(pack.version), pack.hash)
    const saved = store.findSavedAgent(panel.id, id) as unknown as { packVersion?: string; packHash?: string }
    assert.equal(saved?.packVersion, String(pack.version), 'the version is on the session record')
    assert.equal(saved?.packHash, pack.hash, 'the hash is on the session record')
  } finally { try { store.close() } catch { /* already closed */ } await rm(folder, { recursive: true, force: true }) }
})

test('§7.12 the adoption check warns once a session has had time to read the state and has not', async () => {
  const { store, agent, folder } = await fileWorkspace('adoption')
  try {
    const reminders = createRecordingReminders(store, true)
    // The first prompt starts the clock; TaskStart is the lifecycle event that carries it.
    await reminders.hook(agent, { name: 'TaskStart' }, false, async (params) => params)

    assert.equal(reminders.adoption(agent, Date.now()).methodWarning, undefined, 'within the grace window there is no warning')
    const late = Date.now() + adoptionGraceMs + 1_000
    assert.match(reminders.adoption(agent, late).methodWarning ?? '', /has not read the saved state/i, 'after the grace window, not reading the state is surfaced')

    reminders.readState(agent.id)
    const after = reminders.adoption(agent, late)
    assert.equal(after.methodWarning, undefined, 'once it reads the state, the warning clears')
    assert.equal(after.stateRead, true)
  } finally { try { store.close() } catch { /* already closed */ } await rm(folder, { recursive: true, force: true }) }
})

test('§file-guard a file is read only from a Kraflr-owned folder, and path traversal is refused', async () => {
  const base = await realpath(tmpdir())
  const scratch = await mkdtemp(join(base, 'kraflr-scratch-'))
  const workdir = await mkdtemp(join(base, 'kraflr-workdir-'))
  const outside = await mkdtemp(join(base, 'kraflr-outside-'))
  await writeFile(join(scratch, 'a.json'), '{"x":1}')
  await writeFile(join(workdir, 'b.json'), 'hello')
  await writeFile(join(outside, 'c.json'), 'secret')
  const savedScratch = process.env.KRAFLR_AGENT_SCRATCH, savedWork = process.env.KRAFLR_AGENT_WORKDIR
  try {
    process.env.KRAFLR_AGENT_SCRATCH = scratch
    process.env.KRAFLR_AGENT_WORKDIR = workdir
    // Accepted in either Kraflr-owned folder.
    assert.equal(await scratchFile(['--file', join(scratch, 'a.json')], 'note x --file a.json', 1000), '{"x":1}')
    assert.equal(await scratchFile(['--file', join(workdir, 'b.json')], 'note x --file b.json', 1000), 'hello')
    // A sibling folder that is neither is refused.
    await assert.rejects(scratchFile(['--file', join(outside, 'c.json')], 'x', 1000), /inside the current session scratch folder/)
    // Path traversal out of the scratch folder lands in the sibling and is refused on the resolved path.
    await assert.rejects(scratchFile(['--file', join(scratch, '..', basename(outside), 'c.json')], 'x', 1000), /inside the current session scratch folder/)
    // Over the size limit is refused rather than read.
    await writeFile(join(scratch, 'big.txt'), 'x'.repeat(50))
    await assert.rejects(scratchFile(['--file', join(scratch, 'big.txt')], 'x', 10), /too large/)
    // With no scratch folder set, nothing is read — the cwd is not trusted as a fallback.
    delete process.env.KRAFLR_AGENT_SCRATCH
    await assert.rejects(scratchFile(['--file', join(workdir, 'b.json')], 'x', 1000), /KRAFLR_AGENT_SCRATCH is not set/)
  } finally {
    if (savedScratch === undefined) delete process.env.KRAFLR_AGENT_SCRATCH; else process.env.KRAFLR_AGENT_SCRATCH = savedScratch
    if (savedWork === undefined) delete process.env.KRAFLR_AGENT_WORKDIR; else process.env.KRAFLR_AGENT_WORKDIR = savedWork
    await rm(scratch, { recursive: true, force: true }); await rm(workdir, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true })
  }
})
