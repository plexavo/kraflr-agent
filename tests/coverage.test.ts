import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { openStore } from '../server/db.ts'
import { readCoverage, recordCoverage, recordJournal } from '../cli/journal-commands.ts'
import { buildContextPack, packMarkdown } from '../server/context-pack.ts'
import { buildReport } from '../server/report.ts'
import { emptyScope } from '../shared/research.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

/** A synthetic panel with one running session. No target is ever contacted. */
function setup() {
  const store = openStore(':memory:'), panel = store.createPanel({ name: 'Coverage', type: 'web' })
  store.saveScope(panel.id, 0, { ...emptyScope, targetName: 'Synthetic', webTargets: 'https://app.example.test', notes: 'Synthetic lab.', accessMode: 'read_write' })
  const agent: AgentTerminalInfo = { id: randomUUID(), panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent',
    state: 'running', chat: true, parent: true, promptReady: true, startedAt: 'now', scopeVersion: 1, exitCode: null, model: 'claude-opus-5' }
  return { store, panel, agent }
}

const ruledOut = { surface: 'POST /settings', risk: 'access control', outcome: 'ruled_out',
  evidence: 'requireOwner at routes/settings.py:40 runs before the write on every path; a second user got 403.' }

test('the ledger records what was assessed and reads it back, with the open outcomes counted', () => {
  const { store, agent } = setup()
  try {
    assert.equal(recordCoverage(store, agent, ruledOut).outcome, 'ruled_out')
    recordCoverage(store, agent, { surface: 'GET /api/search', risk: 'SSTI', outcome: 'needs_follow_up',
      evidence: 'Reflected on the member side; the admin render path is untested.' })
    recordCoverage(store, agent, { surface: 'GET /api/export', risk: 'IDOR', outcome: 'proof_gap',
      evidence: 'Could not reach a second tenant to test cross-tenant export; an admin session would settle it.' })

    const ledger = readCoverage(store, agent)
    assert.equal(ledger.rows.length, 3)
    assert.equal(ledger.counts.ruled_out, 1)
    assert.equal(ledger.open, 2, 'needs_follow_up and proof_gap are the open outcomes')
    assert.deepEqual(readCoverage(store, agent, 'proof_gap').rows.map((row) => row.surface), ['GET /api/export'])
  } finally { store.close() }
})

test('re-assessing the same surface and risk moves its one row instead of adding a duplicate', () => {
  const { store, agent } = setup()
  try {
    const first = recordCoverage(store, agent, { surface: 'GET /api/search', risk: 'SSTI', outcome: 'needs_follow_up',
      evidence: 'Member side reflects the query; admin render path not yet tested.' })
    const second = recordCoverage(store, agent, { surface: 'get /api/search ', risk: 'SSTI', outcome: 'confirmed',
      evidence: 'Reached the admin template: {{7*7}} rendered 49. Recorded as lead lead-ab12cd34.' })
    assert.equal(first.id, second.id, 'the same surface × risk is the same row, however it is spaced or cased')

    const ledger = readCoverage(store, agent)
    assert.equal(ledger.rows.length, 1, 'one row, not two')
    assert.equal(ledger.rows[0]!.outcome, 'confirmed', 'the current row is the latest assessment')
    assert.equal(ledger.open, 0, 'the earlier needs_follow_up no longer counts as open')
  } finally { store.close() }
})

test('ruling a surface out needs the named control, and the outcome must be a real one', () => {
  const { store, agent } = setup()
  try {
    // No named control — this is the exact "missing information is proof of safety" mistake the ledger refuses.
    assert.throws(() => recordCoverage(store, agent, { surface: 'POST /settings', risk: 'access control',
      outcome: 'ruled_out', evidence: 'looked ok' }), /coverage row was not saved[\s\S]*named control/i)
    // needs_follow_up and not_applicable do not demand evidence.
    assert.equal(recordCoverage(store, agent, { surface: '/healthz', risk: 'authn', outcome: 'not_applicable' }).outcome, 'not_applicable')
    assert.throws(() => recordCoverage(store, agent, { surface: 'POST /settings', risk: 'access control',
      outcome: 'maybe_fine', evidence: 'x' }), /coverage row was not saved[\s\S]*--outcome/i)
  } finally { store.close() }
})

test('open coverage is surfaced in the compiled state and the report, cleared coverage in the report', () => {
  const { store, panel, agent } = setup()
  try {
    // A profile is present and nothing else is open, so the next action falls through to the open coverage.
    recordJournal(store, agent, 'application_profile', { component: 'Settings',
      purpose: 'Lets a signed-in user change their own settings.', fact: 'Guarded by requireSession|routes/settings.py:10' })
    recordCoverage(store, agent, ruledOut)
    recordCoverage(store, agent, { surface: 'GET /api/export', risk: 'IDOR', outcome: 'proof_gap',
      evidence: 'Could not reach a second tenant; an admin session would settle it.' })

    const pack = buildContextPack(store, panel.id)
    assert.deepEqual(pack.openCoverage.map((row) => (row.id ?? '').startsWith('cov-')), [true])
    assert.match(packMarkdown(pack), /## Coverage still open[\s\S]*GET \/api\/export/)
    assert.match(pack.nextAction, /Resolve open coverage cov-/)

    const report = buildReport(store, panel.id)
    assert.match(report, /## Coverage \(2\)/)
    assert.match(report, /### Ruled out \(1\)[\s\S]*POST \/settings/)
    assert.match(report, /\*\*1 still open\*\*/)
  } finally { store.close() }
})
