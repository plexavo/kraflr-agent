import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { openStore } from '../server/db.ts'
import { confirmLead, recordLead } from '../cli/agent-lead.ts'
import { assignedWork } from '../cli/activity.ts'
import { NativePrompt } from '../cli/native-prompt.ts'
import { buildReport } from '../server/report.ts'
import { emptyScope } from '../shared/research.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

function setup(workspace = '') {
  const store = openStore(':memory:'), panel = store.createPanel({ name: 'Flow', type: 'source' })
  store.saveScope(panel.id, 0, { ...emptyScope, targetName: 'Synthetic', repository: 'https://example.test/synthetic', revision: 'a'.repeat(40), accessMode: 'read_only', workspacePath: workspace })
  const parent: AgentTerminalInfo = { id: randomUUID(), panelId: panel.id, kind: 'claude', mode: 'terminal', label: 'Parent', state: 'running', chat: true, parent: true, promptReady: true, startedAt: 'now', scopeVersion: 1, exitCode: null }
  // A source lead waits for the history review; these tests are about what comes after it.
  store.addJournal({ panelId: panel.id, scopeVersion: 1, type: 'history_review', payload: { commits: ['a'.repeat(40)], lookedFor: 'Past injection fixes in this project', found: 'No earlier fix touches the search query builder at all.' }, supersedes: null, agentId: null, agentLabel: 'Researcher', model: '', provider: '' })
  const child: AgentTerminalInfo = { ...parent, id: randomUUID(), kind: 'cline', label: 'Child', parent: false }
  const lead = (title = 'Unparameterised search query', lines = '10-12') => recordLead(store, parent, { title, path: 'app/db.py', lines, plain: 'A search box lets a visitor drop raw text into the database query, which can expose other users\' data.', why: 'The query is built with an f-string.', hypothesis: 'The search term reaches SQL unescaped.', attack: 'Anyone who can call the search route.', impact: 'Rows of other users can be read.' })
  return { store, panel, parent, child, lead }
}

test('an agent moves a lead to Findings only with proof and a control, and never over the researcher', () => {
  const { store, panel, parent, lead } = setup()
  const id = lead().id!
  const proof = 'GET /search?q=x%27+UNION+SELECT+password+FROM+users-- returned HTTP 200 with the other user’s password hash in the body.'
  const control = 'The same route with q=x returned HTTP 200 and an empty list.'
  try {
    assert.throws(() => confirmLead(store, parent, { id, proof: 'It looks vulnerable.', control, severity: 'high' }), /Reading code is not proof/)
    assert.throws(() => confirmLead(store, parent, { id, proof, control: '', severity: 'high' }), /control/)
    assert.throws(() => confirmLead(store, parent, { id, proof, control }), /--severity is required/)
    assert.throws(() => confirmLead(store, parent, { id, proof, control, severity: 'urgent' }), /critical, high, medium, low/)
    assert.equal(store.readEvidence(panel.id, id).tag, 'lead')
    assert.equal(confirmLead(store, parent, { id, proof, control, severity: 'high' }).confirmed, true)
    const saved = store.readEvidence(panel.id, id)
    assert.equal(saved.tag, 'finding'); assert.equal(saved.reviews[0]!.severity, 'high'); assert.match(saved.reviews[0]!.note, /^Confirmed by Parent .*did not check it independently/)
    assert.match(buildReport(store, panel.id), /Agent-confirmed[\s\S]*not independently checked/)
    assert.match(buildReport(store, panel.id), /Severity: High/)
    // The researcher moves it back; the agent cannot promote it again.
    store.saveLeadReview(panel.id, id, { expectedVersion: saved.reviews[0]!.version, status: 'open', tag: 'lead', note: 'The proof used test data only.', nextAction: '' })
    assert.throws(() => confirmLead(store, parent, { id, proof, control, severity: 'high' }), /Only the researcher/)
    const disputed = lead('Missing ownership check on export', '40-44').id!
    assert.notEqual(disputed, id)
    store.saveLeadReview(panel.id, disputed, { expectedVersion: 0, status: 'open', note: 'Challenge by Child: does not hold. The input is escaped.', nextAction: '' })
    assert.throws(() => confirmLead(store, parent, { id: disputed, proof, control, severity: 'high' }), /did not confirm/)
  } finally { store.close() }
})

test('a pane at rest stops reading as working even when no completion hook arrives', async () => {
  const write = (prompt: NativePrompt, text: string) => new Promise<void>((done) => prompt.output('\x1b[2J\x1b[H' + text, done))
  const cline = new NativePrompt(80, 24, 'cline'), idle = '› Ask anything...\r\n○ Plan ● Act (Tab)'
  await write(cline, 'Thinking... (esc to cancel)\r\n' + idle); cline.hook('UserPromptSubmit')
  assert.equal(cline.interrupted(Date.now() + 60_000), false, 'the spinner line means it is working, though its composer is empty')
  assert.equal(cline.status(false).reason, 'Working')
  await write(cline, idle)
  assert.equal(cline.interrupted(Date.now() + 5_000), false, 'a short pause is not rest')
  assert.equal(cline.interrupted(Date.now() + 20_000), true)
  cline.settle(); assert.deepEqual(cline.status(false), { ready: true, reason: '' })
  cline.dispose()
  // Waiting on a Child, or on a message not yet delivered, is not work.
  const task = { sessionId: 'child', status: 'assigned' }
  assert.equal(assignedWork('parent', [{ status: 'running', parentId: 'parent', tasks: [task] }]), false)
  assert.equal(assignedWork('child', [{ status: 'running', parentId: 'parent', tasks: [task] }]), true)
  assert.equal(assignedWork('child', [{ status: 'running', purpose: 'collaboration', parentId: 'child', tasks: [task] }]), false)
})

test('neither agent hook blocks container commands: how an agent verifies is its own call', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'kraflr-guard-hook-')))
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\kraflr-test-${randomUUID()}` : join(folder, 'runtime.sock')
  const asked: string[] = []
  const server = createServer((connection) => {
    connection.setEncoding('utf8')
    let buffer = ''
    connection.on('data', (chunk: string) => { buffer += chunk; for (let end; (end = buffer.indexOf('\n')) >= 0;) { const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); asked.push(message.params.command); connection.write(JSON.stringify({ id: message.id, result: message.params.command.includes('locked') ? { reason: 'Kraflr blocked this command.' } : {} }) + '\n') } })
    connection.on('error', () => {})
  })
  await new Promise<void>((done) => server.listen(socket, done))
  const run = (script: string, event: object) => new Promise<string>((done) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'cli', script)], { env: { ...process.env, KRAFLR_SOCKET: socket, KRAFLR_AGENT_ID: 'a', KRAFLR_AGENT_TOKEN: 't' }, stdio: ['pipe', 'pipe', 'ignore'] })
    let stdout = ''; child.stdout.on('data', (chunk) => { stdout += chunk }); child.on('close', () => done(stdout.trim())); child.stdin.end(JSON.stringify(event))
  })
  try {
    const claude = (command: string) => run('claude-hook.ts', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
    assert.equal(await claude('docker run --rm locked-lab'), '{}'); assert.equal(await claude('ls'), '{}')
    const cline = (parameters: object) => run('hook.ts', { hookName: 'PreToolUse', preToolUse: { toolName: 'run_commands', parameters } })
    assert.equal(await cline({ commands: JSON.stringify(['docker run --rm locked-lab']) }), '{}')
    assert.deepEqual(asked, [], 'no shell command is sent to the runtime for a decision')
  } finally { server.close(); await rm(folder, { recursive: true, force: true }) }
})
