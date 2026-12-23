import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, realpath, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../server/db.ts'
import { installMethodology, methodology, repoRoot } from '../server/methodology.ts'
import { agentState, proofCeiling, recordCheckpoint, recordJournal, requestStage, requireCheckpointForClaim } from '../cli/journal-commands.ts'
import { confirmLead, flagValue, parseFlags, recordLead } from '../cli/agent-lead.ts'
import { compiledContext, createRecordingReminders } from '../cli/recording.ts'
import { buildContextPack, packDigest, packMarkdown, staleAfterDays, staleInvestigation } from '../server/context-pack.ts'
import { parseJournalMarkdown } from '../server/journal-import.ts'
import { modelAllowList, modelOffList, saveModelAllowList } from '../server/kraflr-settings.ts'
import { journalInput, journalSummary, parseJournal, type JournalType } from '../shared/journal.ts'
import { independentReview, unreviewedFindings, buildReport } from '../server/report.ts'
import { emptyScope } from '../shared/research.ts'
import { defaultStage } from '../shared/investigation.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

/** A synthetic panel with two sessions. No target is ever contacted by these tests. */
function setup(accessMode: 'read_only' | 'read_write' = 'read_write') {
  const store = openStore(':memory:'), panel = store.createPanel({ name: 'Method', type: 'web' })
  store.saveScope(panel.id, 0, { ...emptyScope, targetName: 'Synthetic', webTargets: 'https://app.example.test', notes: 'Synthetic lab.', accessMode })
  const base: AgentTerminalInfo = { id: randomUUID(), panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent',
    state: 'running', chat: true, parent: true, promptReady: true, startedAt: 'now', scopeVersion: 1, exitCode: null, model: 'claude-opus-5' }
  const second: AgentTerminalInfo = { ...base, id: randomUUID(), label: 'Child', parent: false, kind: 'cline', model: 'gpt-5' }
  return { store, panel, agent: base, second }
}

const profile = {
  component: 'Report export',
  purpose: 'Lets a signed-in user download a CSV of the reports they own.',
  fact: 'The route is registered behind requireSession|routes/api.py:84',
  unknown: 'Whether an admin token takes a different path',
}
const hypothesis = {
  claim: 'The export route does not filter by owner, so any signed-in user can export any account.',
  observations: 'A 200 with another account’s CSV',
  alternatives: 'Account 7 is a shared demo account',
  'expected-if-true': 'A second ordinary user also receives account 7’s CSV.',
  'expected-if-alternative': 'The second user receives 403.',
  test: 'Sign in as a second ordinary user, confirm the identity via /api/me, then request the same id.',
  'evidence-needed': 'The /api/me response and the export response for that user.',
}
const checkpoint = {
  investigated: 'The export route with ids from other accounts, as an ordinary user and signed out, plus the shared service layer.',
  verified: 'Every id outside the caller’s own account returned 403 before any file was read.',
  rejected: 'The hypothesis that the export route skips the ownership filter: it shares the filtered query with the list view.',
  unknown: 'Whether a service-to-service token takes a different path into the same export.',
  reason: 'The ownership check holds for every case reachable from here.',
  'stop-reason': 'hypothesis_exhausted',
}

test('an investigation starts at the first stage, and every move is kept with its reason', () => {
  const { store, panel, agent } = setup()
  try {
    assert.equal(store.readStage(panel.id).stage, defaultStage)
    assert.throws(() => requestStage(store, agent, { stage: 'OBSERVE' }), /--reason/)
    assert.throws(() => requestStage(store, agent, { stage: 'NOT_A_STAGE', reason: 'because' }), /is not a stage/)
    const moved = requestStage(store, agent, { stage: 'app intel', reason: 'Reading the export flow before testing it.' })
    assert.equal(moved.stage, 'APP_INTEL', 'a spoken stage name is accepted')
    requestStage(store, agent, { stage: 'INVESTIGATE', reason: 'The profile is written; testing the ownership check now.' })
    // Going back is ordinary research, and is recorded as such rather than refused.
    const back = requestStage(store, agent, { stage: 'OBSERVE', reason: 'The profile was wrong about where authority lives.' })
    assert.equal(back.backward, true)
    assert.deepEqual(store.stageHistory(panel.id).map((item) => item.stage), ['OBSERVE', 'INVESTIGATE', 'APP_INTEL'],
      'the first stage is implicit; only real moves are written')
    assert.match(store.stageHistory(panel.id)[0]!.reason, /where authority lives/)
  } finally { store.close() }
})

test('an agent cannot declare an investigation finished, and a checkpoint turns it into a request', () => {
  const { store, panel, agent } = setup()
  try {
    assert.throws(() => requestStage(store, agent, { stage: 'COMPLETED', reason: 'I believe this is finished.' }),
      /Only the researcher can set[\s\S]*--purpose stage/)
    recordCheckpoint(store, agent, { ...checkpoint, purpose: 'stage', stage: 'COMPLETED' })
    const asked = requestStage(store, agent, { stage: 'COMPLETED', reason: 'Everything reachable in this scope is accounted for.' })
    assert.equal(asked.awaitingResearcher, true)
    assert.equal(store.readStage(panel.id).stage, 'SCOPE', 'the stage does not move; the researcher still decides')
    assert.match(asked.hint, /theirs to set/)
  } finally { store.close() }
})

test('an anomaly needs more than one explanation, and a hypothesis needs an alternative', () => {
  const { store, agent } = setup()
  try {
    const anomaly = { what: 'The export route returned 200 for an id belonging to another account.',
      unexpected: 'The profile says the service layer filters every query by owner.',
      relevance: 'Any signed-in user could read another account’s customer data.',
      confidence: 'medium', 'next-question': 'Which account does this cookie authenticate as?' }
    assert.throws(() => recordJournal(store, agent, 'anomaly', { ...anomaly, explanations: 'The filter is missing' }),
      /--explanation[\s\S]*at least 2/)
    const saved = recordJournal(store, agent, 'anomaly',
      { ...anomaly, explanations: ['The filter is missing on the export', 'Account 7 is a shared demo account'] })
    assert.match(saved.id, /^anom-[a-f0-9]{8}$/)
    assert.throws(() => recordJournal(store, agent, 'hypothesis', { ...hypothesis, alternatives: '' }),
      /--alternatives: alternative explanations needs at least one entry/)
    assert.match(recordJournal(store, agent, 'hypothesis', hypothesis).id, /^hyp-/)
  } finally { store.close() }
})

test('an experiment needs a real hypothesis, an application profile, and a proof level the scope allows', () => {
  const { store, panel, agent } = setup('read_write')
  try {
    const claim = recordJournal(store, agent, 'hypothesis', hypothesis).id
    const experiment = { hypothesis: claim, action: 'Signed in as user B (id 12, role user) and requested GET /api/export?id=7.',
      result: 'HTTP 200 with account 7’s CSV, 40 rows.' }
    // Nothing is tested before somebody has described what they are testing.
    assert.throws(() => recordJournal(store, agent, 'experiment', { ...experiment, 'proof-level': 1 }),
      /Understand the application before testing it/)
    // Saying why a profile does not apply is a real answer, and it is kept.
    assert.match(recordJournal(store, agent, 'experiment', { ...experiment, 'proof-level': 1, 'profile-not-applicable': 'A single endpoint given with no surrounding application.' }).id, /^exp-/)
    recordJournal(store, agent, 'application_profile', profile)
    assert.match(recordJournal(store, agent, 'experiment', { ...experiment, 'proof-level': 1 }).id, /^exp-/)
    // A hypothesis that does not exist, and one that is not a hypothesis at all.
    assert.throws(() => recordJournal(store, agent, 'experiment', { ...experiment, hypothesis: 'hyp-deadbeef', 'proof-level': 1 }), /No hypothesis hyp-deadbeef/)
    assert.throws(() => recordJournal(store, agent, 'experiment', { ...experiment, hypothesis: 'not-an-id', 'proof-level': 1 }), /needs the id of the hypothesis/)
    // The panel allows level 2, but only once the researcher raises it.
    assert.equal(proofCeiling(store, panel.id), 1)
    assert.throws(() => recordJournal(store, agent, 'experiment', { ...experiment, 'proof-level': 2 }), /level 2 test needs the researcher/)
    store.setProofLevel(panel.id, 2)
    assert.equal(proofCeiling(store, panel.id), 2)
    assert.match(recordJournal(store, agent, 'experiment', { ...experiment, 'proof-level': 2 }).id, /^exp-/)
  } finally { store.close() }
})

test('a read-only scope caps the proof level however the panel is set', () => {
  const { store, panel, agent } = setup('read_only')
  try {
    store.setProofLevel(panel.id, 2)
    assert.equal(proofCeiling(store, panel.id), 1, 'the saved access mode is the authority, not the panel setting')
    recordJournal(store, agent, 'application_profile', profile)
    const claim = recordJournal(store, agent, 'hypothesis', hypothesis).id
    assert.throws(() => recordJournal(store, agent, 'experiment', { hypothesis: claim, 'proof-level': 2,
      action: 'Would have changed the stored record to show impact.', result: 'Not run: the scope does not allow it.' }), /needs the researcher/)
  } finally { store.close() }
})

test('a session cannot review its own work, and another session can', () => {
  const { store, agent, second } = setup()
  try {
    const claim = recordJournal(store, agent, 'hypothesis', hypothesis).id
    const review = { subject: claim, verdict: 'upheld',
      alternative: 'Account 7 could be a shared demo account, which would explain the 200 without any flaw.',
      evidence: 'Checked /api/accounts/7 as an admin: owned by one customer, not flagged as a demo.' }
    assert.throws(() => recordJournal(store, agent, 'review', review), /you recorded .* yourself|not independent/i)
    const saved = recordJournal(store, second, 'review', review)
    assert.match(saved.id, /^rev-/)
    const stored = store.readJournal(agent.panelId, saved.id)!
    assert.equal(stored.type, 'review')
    assert.equal((stored.payload as { reviewerKind: string }).reviewerKind, 'agent', 'an agent cannot pass itself off as the researcher')
  } finally { store.close() }
})

test('a Finding reaches report drafting only once somebody else has tried to break it', () => {
  const { store, panel, agent, second } = setup()
  try {
    const lead = recordLead(store, agent, { title: 'Export ignores the owner', path: 'GET /api/export',
      plain: 'A signed-in user can change a number in the URL and download other users’ exported files.',
      why: 'The id is taken from the query.', hypothesis: 'The export is not checked against the owner.',
      attack: 'Any signed-in user changes the id.', impact: 'Other users’ exports can be read.' }).id!
    confirmLead(store, agent, { id: lead, proof: 'As user B (id 12, role user), GET /api/export?id=7 returned HTTP 200 with account 7’s CSV: 40 rows including customer emails.',
      control: 'As user C, the same id returned HTTP 403 and their own id returned only their own rows.', severity: 'high' })
    assert.deepEqual(unreviewedFindings(store, panel.id).map((item) => item.id), [lead])
    assert.throws(() => requestStage(store, agent, { stage: 'REPORT', reason: 'Writing this up now.' }),
      /only been examined by the session that claimed it[\s\S]*note review/)
    assert.match(buildReport(store, panel.id), /## Not independently reviewed \(1\)/)

    recordJournal(store, second, 'review', { subject: lead, verdict: 'upheld',
      alternative: 'The account could be a shared demo account, which would explain the 200 without a flaw.',
      evidence: 'Repeated it as a third ordinary user (id 14) and also received account 7’s rows.' })
    assert.deepEqual(unreviewedFindings(store, panel.id), [])
    assert.equal(independentReview(store, panel.id, store.readEvidence(panel.id, lead)).by, 'Child')
    assert.equal(requestStage(store, agent, { stage: 'REPORT', reason: 'Reviewed and ready to write up.' }).stage, 'REPORT')
    const report = buildReport(store, panel.id)
    assert.doesNotMatch(report, /## Not independently reviewed/)
    assert.match(report, /- Independent review: yes, by Child/)
    assert.match(report, /## Investigation record/)
  } finally { store.close() }
})

test('a review that does not uphold a Finding does not let it through', () => {
  const { store, panel, agent, second } = setup()
  try {
    const lead = recordLead(store, agent, { title: 'Reset token is reusable', path: 'POST /api/reset',
      plain: 'A password reset link might work more than once.', why: 'No single-use flag is set.',
      hypothesis: 'The token is not invalidated after use.', attack: 'Anyone holding an old link.',
      impact: 'An old link could take over an account.' }).id!
    confirmLead(store, agent, { id: lead, proof: 'Used the same reset token twice and both requests returned HTTP 200 with a new session cookie each time.',
      control: 'A token that had been explicitly revoked returned HTTP 400.', severity: 'high' })
    recordJournal(store, second, 'review', { subject: lead, verdict: 'not_upheld',
      alternative: 'The second request may have succeeded because the first never consumed the token in the test setup.',
      evidence: 'Repeated it with logging on: the first request failed silently, so the token was never used.' })
    assert.deepEqual(unreviewedFindings(store, panel.id).map((item) => item.id), [lead])
    assert.throws(() => requestStage(store, agent, { stage: 'REPORT', reason: 'Writing up.' }), /has to try to falsify/)
    assert.match(buildReport(store, panel.id), /found it not upheld/)
  } finally { store.close() }
})

test('a proof gap records an unresolved candidate and leaves the lead open — it closes nothing', () => {
  const { store, panel, agent } = setup()
  try {
    const lead = recordLead(store, agent, { title: 'Search may reach a second sink', path: 'GET /search',
      plain: 'The search box might be rendered unescaped somewhere I could not reach.',
      why: 'The query is reflected; a second consumer is unverified.',
      hypothesis: 'An admin view renders the same query without escaping.',
      attack: 'A crafted query later seen by an admin.', impact: 'Stored XSS if the admin sink is unescaped.' }).id!
    const gap = recordJournal(store, agent, 'proof_gap', {
      subject: lead,
      what: 'The /search endpoint reflects the query; I could not tell whether an admin template also renders it unescaped.',
      tried: 'Sprayed XSS and SSTI probes at ?q= and read the response: all output autoescaped on the member side.',
      gap: 'I could not reach the admin role, so the admin-side render path for the same input was never tested.',
      'would-settle': 'An admin session, or the admin search template source, would confirm or rule out the second sink.',
      confidence: 'low' })
    assert.match(gap.id, /^gap-/)
    assert.equal(store.readJournal(panel.id, gap.id)!.type, 'proof_gap')
    // The whole point: it is not a closure. The lead is still an open lead, not killed, not a finding.
    assert.equal(store.readEvidence(panel.id, lead).tag, 'lead')
    // The specific gap and what would settle it are required — a proof gap with no named gap is not a record.
    assert.throws(() => recordJournal(store, agent, 'proof_gap', {
      what: 'Something might be wrong on the /search endpoint, not sure.',
      tried: 'Looked at the response a bit and was not certain either way.',
      'would-settle': 'More time to look.' }), /proof gap record was not saved[\s\S]*gap/i)
  } finally { store.close() }
})

test('an area is not called finished without the work written down', () => {
  const { store, agent } = setup()
  try {
    for (const claim of ['The export area is now hardened.', 'I have exhausted this attack surface.',
      'The upload route is not exploitable.', 'No vulnerabilities in the admin panel.']) {
      assert.throws(() => requireCheckpointForClaim(store, agent, claim), /is a claim that an area is finished/)
    }
    requireCheckpointForClaim(store, agent, 'I tested four payloads on the export route and all were rejected.')
    recordCheckpoint(store, agent, { ...checkpoint, purpose: 'pause' })
    requireCheckpointForClaim(store, agent, 'The export area is now hardened.')
  } finally { store.close() }
})

test('the compiled state is the same for the same records, and a child is given less of it', () => {
  const { store, panel, agent } = setup()
  try {
    recordJournal(store, agent, 'application_profile', profile)
    const claim = recordJournal(store, agent, 'hypothesis', hypothesis).id
    recordJournal(store, agent, 'experiment', { hypothesis: claim, 'proof-level': 1,
      action: 'Signed in as user B and requested GET /api/export?id=7.', result: 'HTTP 200 with account 7’s CSV.' })
    const first = buildContextPack(store, panel.id, 'Check the export route')
    const again = buildContextPack(store, panel.id, 'Check the export route')
    assert.equal(packDigest(first), packDigest(again), 'the same records compile to the same pack')
    assert.notEqual(packDigest(first), packDigest(buildContextPack(store, panel.id, 'Something else')))
    const child = buildContextPack(store, panel.id, 'Check the export route', 'child')
    assert.ok(child.hypotheses.length <= 1 && !child.experiments.length, 'a child gets the question, not the whole history')
    const markdown = packMarkdown(first)
    assert.match(markdown, /Report export/); assert.match(markdown, /does not filter by owner/)
    assert.match(agentState(store, agent, { full: true }).markdown!, /Report export/)
  } finally { store.close() }
})

test('a revised record keeps what it replaced, and nothing is ever deleted', () => {
  const { store, panel, agent } = setup()
  try {
    const first = recordJournal(store, agent, 'application_profile', profile).id
    const revised = recordJournal(store, agent, 'application_profile',
      { ...profile, id: first, fact: 'The ownership filter runs in the service layer|app/exports.py:31' }).id
    assert.notEqual(first, revised)
    assert.equal(store.readJournal(panel.id, first)!.id, first, 'the earlier version is still readable')
    assert.equal(store.readJournal(panel.id, revised)!.supersedes, first)
    const current = store.listJournal(panel.id, 'application_profile', 1, 10)
    assert.deepEqual(current.map((item) => item.id), [revised], 'only the newest version is current')
    assert.equal(store.journalPage(panel.id, 0).records.length, 1, 'the superseded version is kept but no longer listed as current')
  } finally { store.close() }
})

test('the refusal log counts events against sessions, and an idle day is not reported as a clean one', () => {
  const { store, panel, agent } = setup()
  try {
    store.addModelEvent({ panelId: panel.id, agentId: agent.id, model: 'claude-opus-5', provider: 'anthropic',
      adapter: 'claude', stage: 'INVESTIGATE', task: 'Testing the export route', scopeGiven: true,
      outcome: 'hard_refusal', auto: false, detail: 'Declined to send the request.' })
    const page = store.listModelEvents(0)
    assert.equal(page.events.length, 1)
    assert.equal(page.events[0]!.outcome, 'hard_refusal')
    const rates = store.refusalRates(14)
    const today = rates.find((day) => day.events > 0)
    assert.ok(today, 'the day with the event is reported')
    assert.equal(today!.byOutcome.hard_refusal, 1)
    assert.ok(rates.every((day) => day.events > 0 || day.rate === null), 'a day when nothing ran has no rate, rather than a rate of zero')
  } finally { store.close() }
})

test('notes written outside Kraflr import as records, and what does not pass says why', () => {
  const { store, panel } = setup()
  try {
    const parsed = parseJournalMarkdown([
      '# Export review notes',
      '',
      '## Application profile',
      '- component: Report export',
      '- purpose: Lets a signed-in user download a CSV of the reports they own.',
      '- fact: The route is registered behind requireSession|routes/api.py:84',
      '- unknown: Whether an admin token takes a different path',
      '',
      '## Anomaly: the export returns 200 for other accounts',
      '- what: GET /api/export?id=7 as user A returned 200 with account 7’s CSV.',
      '- unexpected: The profile says the service layer filters every query by owner.',
      '- explanation: The filter is missing on the export path.',
      '- explanation: Account 7 is a shared demo account.',
      '  It is listed in the seed data.',
      '- relevance: Any signed-in user could read another account’s customer data.',
      '- confidence: medium',
      '- next question: Which account does this cookie authenticate as?',
      '',
      '## Observation',
      '- what: too short',
      '',
      '## Random thoughts',
      '- these are not a record type',
    ].join('\n'))
    assert.deepEqual(parsed.records.map((item) => item.type), ['application_profile', 'anomaly', 'observation'])
    assert.match(parsed.problems[0]!, /"Random thoughts" does not name a record type/)
    // A repeated field adds a line, and loose text under a field is kept with it rather than dropped.
    assert.equal(parsed.records[1]!.flags.explanation,
      'The filter is missing on the export path.\nAccount 7 is a shared demo account.\nIt is listed in the seed data.')
    assert.equal(parsed.records[1]!.flags['next-question'], 'Which account does this cookie authenticate as?')

    // The caller validates each one exactly as if an agent had typed it.
    const saved: string[] = [], problems: string[] = []
    for (const entry of parsed.records) {
      try { saved.push(store.addJournal({ panelId: panel.id, scopeVersion: panel.scopeVersion, type: entry.type,
        payload: parseJournal(entry.type, journalInput(entry.type, entry.flags)) as never, supersedes: null,
        agentId: null, agentLabel: 'Imported', model: '', provider: '' }).id) }
      catch (error) { problems.push((error as Error).message) }
    }
    assert.equal(saved.length, 2, 'the two complete records import; the short observation does not')
    assert.match(problems[0]!, /An observation record was not saved/)
    assert.equal(store.journalCounts(panel.id).anomaly, 1)
  } finally { store.close() }
})

test('a record that repeats one already saved is reported, and saved anyway', () => {
  const { store, agent } = setup()
  try {
    const first = recordJournal(store, agent, 'application_profile', profile)
    assert.equal(first.similarTo, undefined)
    const again = recordJournal(store, agent, 'application_profile',
      { ...profile, purpose: 'Lets a signed-in user download a CSV of reports they own.' })
    assert.equal(again.similarTo, first.id)
    assert.match(again.note!, /reads very like/)
    assert.ok(store.readJournal(agent.panelId, again.id), 'it is still saved; the agent decides, not Kraflr')
    const different = recordJournal(store, agent, 'application_profile',
      { component: 'Password reset', purpose: 'Emails a one-time link so somebody locked out can set a new password.',
        unknown: 'Whether the token is invalidated after use' })
    assert.equal(different.similarTo, undefined)
    // Two leads that describe the same suspicion in different words are flagged for a reader to judge.
    const lead = recordLead(store, agent, { title: 'Export ignores the owner', path: 'GET /api/export',
      plain: 'A signed-in user can change a number in the URL and download other users’ exported files.',
      why: 'The id comes straight from the query string.', hypothesis: 'The export is not checked against the owner.',
      attack: 'Any signed-in user changes the id.', impact: 'Other users’ exports can be read.' })
    const repeat = recordLead(store, agent, { title: 'Export does not check the owner', path: 'GET /api/export?id=',
      plain: 'A signed-in user can change the number in the URL and download other users’ exported files.',
      why: 'The id comes straight from the query string, unchecked.', hypothesis: 'The export is not checked against its owner.',
      attack: 'Any signed-in user changes the id value.', impact: 'Other users’ exports can be read.' })
    assert.equal(repeat.similarTo, lead.id)
  } finally { store.close() }
})

test('an investigation left in the middle is reported, and one that was ended is not', () => {
  const { store, panel, agent } = setup()
  try {
    const now = Date.now()
    assert.equal(staleInvestigation(store, panel.id, now), undefined, 'a fresh investigation is not stale')
    requestStage(store, agent, { stage: 'INVESTIGATE', reason: 'Testing the ownership check on the export route.' })
    assert.equal(staleInvestigation(store, panel.id, now), undefined)
    const later = now + (staleAfterDays + 4) * 86_400_000
    const warning = staleInvestigation(store, panel.id, later)
    assert.ok(warning && warning.days >= staleAfterDays, 'it is reported once the threshold passes')
    assert.match(warning!.text, /still at Investigating[\s\S]*no checkpoint saying where it stopped/)
    // Saying where it stopped is what clears it: either a stage that is an ending, or fresh work.
    store.moveStage(panel.id, 'PAUSED', 'Waiting on credentials for the admin path.', { agentLabel: 'Researcher' })
    assert.equal(staleInvestigation(store, panel.id, later), undefined, 'a paused investigation is not an abandoned one')
  } finally { store.close() }
})

test('a model outside the panel’s allow list is marked, never blocked', async () => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'kraflr-models-'))
  try {
    assert.equal(modelAllowList(folder, 'p1'), undefined, 'no list means any model may work')
    assert.equal(modelOffList(folder, 'p1', 'claude-opus-5'), undefined)
    assert.deepEqual(saveModelAllowList(folder, 'p1', [' Claude-Opus-5 ', 'gpt-5', '']), ['claude-opus-5', 'gpt-5'])
    assert.equal(modelOffList(folder, 'p1', 'claude-opus-5-20260101'), undefined, 'a dated build of an allowed model is allowed')
    assert.equal(modelOffList(folder, 'p1', undefined), undefined, 'a session whose model is not known yet is not marked')
    assert.match(modelOffList(folder, 'p1', 'some-other-model')!, /not in this panel's allow list[\s\S]*cannot change a native agent's model/)
    assert.equal(modelOffList(folder, 'p2', 'some-other-model'), undefined, 'the list is per panel')
    assert.deepEqual(saveModelAllowList(folder, 'p1', []), [])
    assert.equal(modelOffList(folder, 'p1', 'some-other-model'), undefined, 'clearing the list removes the restriction')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('the flags an agent types reach the record intact', () => {
  // An unquoted value runs to several words, and punctuation inside it is untouched.
  assert.deepEqual(parseFlags(['--what', 'GET', '/api/export?id=7', 'returned', '200.', '--where', 'GET /api/export']),
    { what: 'GET /api/export?id=7 returned 200.', where: 'GET /api/export' })
  // A repeated list flag adds a line; a repeated ordinary flag replaces, as it always has.
  assert.deepEqual(parseFlags(['--explanation', 'The filter is missing', '--explanation', 'It is a shared account']),
    { explanation: 'The filter is missing\nIt is a shared account' })
  assert.deepEqual(parseFlags(['--purpose', 'first', '--purpose', 'second']), { purpose: 'second' })
  assert.deepEqual(parseFlags(['--fact', 'A|routes/api.py:84', '--fact', 'B|app/exports.py:31']),
    { fact: 'A|routes/api.py:84\nB|app/exports.py:31' })
  // A flag with no value is an empty string, not a missing key, so validation names it rather than calling it absent.
  assert.deepEqual(parseFlags(['--reason']), { reason: '' })
  assert.deepEqual(parseFlags(['stray', 'words', '--what', 'x']), { what: 'x' }, 'text before the first flag is ignored')
  assert.equal(flagValue(['state', '--task', 'check', 'the', 'export', '--full'], '--task'), 'check the export')
  assert.equal(flagValue(['state'], '--task'), undefined)

  // End to end: what an agent types becomes the payload the schema expects.
  const typed = ['--component', 'Report export', '--purpose', 'Lets a signed-in user download their own reports.',
    '--fact', 'Behind requireSession|routes/api.py:84', '--fact', 'Filtered in the service layer|app/exports.py:31',
    '--unknown', 'Whether an admin token differs']
  const payload = parseJournal('application_profile', journalInput('application_profile', parseFlags(typed)))
  assert.equal(payload.component, 'Report export')
  assert.deepEqual(payload.facts.map((item) => item.source), ['routes/api.py:84', 'app/exports.py:31'])
  assert.deepEqual(payload.unknowns, ['Whether an admin token differs'])
  // The checkpoint's --unknown is its own field, not the profile's list of unknowns.
  const chk = parseJournal('checkpoint', journalInput('checkpoint', parseFlags(['--purpose', 'pause',
    '--investigated', checkpoint.investigated, '--verified', checkpoint.verified, '--rejected', checkpoint.rejected,
    '--unknown', checkpoint.unknown, '--reason', checkpoint.reason, '--stop-reason', 'time_limit'])))
  assert.equal(chk.unknown, checkpoint.unknown)
  assert.equal(chk.stopReason, 'time_limit')
})

/**
 * Every agent kind is held to the same method. The pack is installed into the session's own folder and named in the one
 * instruction line that session reads first, so which CLI happens to pick up a lead cannot change the method behind it.
 */
test('the research method is installed for every agent kind, not only the native panes', async () => {
  const base = await realpath(tmpdir()), folder = await mkdtemp(join(base, 'kraflr-pack-'))
  try {
    const line = await installMethodology(repoRoot, folder)
    assert.match(line, /^Kraflr research method, version \d+ \([0-9a-f]{12}\): read kraflr-methodology\/SKILL\.md now/,
      'the instruction names the pack, its version and its hash')

    const skill = await readFile(join(folder, 'kraflr-methodology', 'SKILL.md'), 'utf8')
    assert.match(skill, /name:\s*Kraflr research method/, 'the skill itself is on disk beside the session')
    assert.match(skill, /You cannot review your own work/, 'it states what Kraflr will actually refuse')
    const references = await readdir(join(folder, 'kraflr-methodology', 'references'))
    assert.ok(references.length >= 5, `the step references are installed too, got ${references.length}`)
    assert.ok(references.includes('experiments-and-proof.md'))

    // Same pack, same hash, whichever path installed it: an old record can be read against the method that produced it.
    const pack = await methodology(repoRoot)
    assert.ok(pack && pack.hash && pack.version >= 1)
    const second = await mkdtemp(join(base, 'kraflr-pack-'))
    try { assert.equal(await installMethodology(repoRoot, second), line, 'two sessions are given the same method') }
    finally { await rm(second, { recursive: true, force: true }) }
  } finally { await rm(folder, { recursive: true, force: true }) }
})

/**
 * A record's one-line summary is read in the journal, in the compiled pack and in the report, so it must stay legible when
 * a field it expects is absent — an imported note, or a record written under an earlier version of the schema.
 */
test('a record summary leaves out what it does not know instead of printing bare punctuation', () => {
  const summary = (type: JournalType, payload: Record<string, unknown>) => journalSummary({ type, payload } as never)

  assert.equal(summary('observation', { where: 'GET /api/export', what: 'Returned 200 for another id.' }),
    'GET /api/export — Returned 200 for another id.')
  assert.equal(summary('observation', { what: 'Returned 200 for another id.' }), 'Returned 200 for another id.',
    'no leading dash when the place is not recorded')
  assert.equal(summary('observation', { where: 'GET /api/export' }), 'GET /api/export')

  assert.equal(summary('anomaly', { what: 'The filter is absent.', confidence: 'medium', status: 'open' }),
    'The filter is absent. (confidence medium, open)')
  assert.equal(summary('anomaly', { what: 'The filter is absent.' }), 'The filter is absent.',
    'no empty parenthetical')
  assert.equal(summary('anomaly', { what: 'The filter is absent.', status: 'open' }), 'The filter is absent. (open)')

  assert.equal(summary('hypothesis', { claim: 'Not owner-scoped.' }), 'Not owner-scoped.', 'no empty brackets')
  assert.equal(summary('hypothesis', { claim: 'Not owner-scoped.', result: 'upheld' }), 'Not owner-scoped. [upheld]')
  assert.equal(summary('experiment', { result: '7 returned 200.' }), '7 returned 200.', 'no leading arrow')
  assert.equal(summary('checkpoint', { purpose: 'pause' }), 'pause', 'no trailing colon')
  assert.equal(summary('review', { verdict: 'upheld' }), 'upheld')
  assert.equal(summary('application_profile', {}), '', 'an empty record summarises to nothing, not to ": "')

  // Whitespace counts as absent: a field of spaces must not reinstate the separator.
  assert.equal(summary('observation', { where: '   ', what: 'Returned 200.' }), 'Returned 200.')
})

test('every agent kind is given the saved state with its prompt, not only Claude Code', async () => {
  // The compiled state used to reach Claude Code alone, because the only code that pushed it lived behind a `kind === 'claude'` check. A panel does
  // not become less of an investigation because OpenCode or Cline picked it up, so the same text now goes to all three.
  const { store, panel, agent, second } = setup()
  try {
    recordJournal(store, agent, 'application_profile', profile)
    recordJournal(store, agent, 'anomaly', { what: 'The export route returned 200 for another account’s id.',
      unexpected: 'The profile says every query is filtered by owner.', relevance: 'A signed-in user could read another account’s data.',
      confidence: 'medium', 'next-question': 'Which account does this cookie authenticate as?',
      explanations: ['The filter is missing on the export', 'Account 7 is a shared demo account'] })
    const reminders = createRecordingReminders(store)
    const opencode: AgentTerminalInfo = { ...agent, id: randomUUID(), kind: 'opencode', label: 'Reader' }

    for (const who of [agent, second, opencode]) {
      const prompt = await reminders.hook(who, { name: 'UserPromptSubmit' }, false, async () => ({})) as { context?: string }
      assert.ok(typeof prompt.context === 'string' && prompt.context.includes('Kraflr state: stage'),
        `${who.kind} is given the state with its prompt`)
      assert.ok(prompt.context!.includes('Open anomaly:'), `${who.kind} is told what is still open`)
    }
    // Each CLI names the start of a session differently; both names carry the state.
    for (const name of ['SessionStart', 'TaskStart']) {
      const start = await reminders.hook(agent, { name }, false, async () => ({})) as { context?: string }
      assert.ok(typeof start.context === 'string', `${name} carries the state`)
    }
    // The text itself does not depend on the kind: an OpenCode session and a Claude session on the same panel read the same thing.
    assert.equal(compiledContext(store, { ...agent, kind: 'opencode' }), compiledContext(store, agent),
      'what an agent is told does not depend on which CLI picked up the panel')
    assert.ok(compiledContext(store, agent).includes(panel.id) === false, 'the state is written for the agent, not a dump of ids')
  } finally { store.close() }
})
