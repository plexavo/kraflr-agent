import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { spawn } from 'node:child_process'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { openStore } from '../server/db.ts'
import { createResearchTeam } from '../server/research-team.ts'
import { openClineWorker } from '../server/cline-worker.ts'
import { decodeReport, plainReply } from '../shared/report-text.ts'
import { emptyScope } from '../shared/research.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'

const wrap = (data: object) => '```kraflr-result\n' + JSON.stringify(data) + '\n```'
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
async function finished(store: ReturnType<typeof openStore>, panel: string, id: string) {
  for (let i = 0; i < 100 && store.readResearchRun(panel, id).status === 'running'; i++) await tick()
  return store.readResearchRun(panel, id)
}
function session(panelId: string, parent: boolean): AgentTerminalInfo {
  return { id: randomUUID(), panelId, kind: 'cline', mode: 'cline-worker', label: parent ? 'Parent' : 'Reviewer',
    parent, chat: true, state: 'running', scopeVersion: 1, startedAt: new Date().toISOString(), exitCode: null }
}

test('report variants decode without another model call and malformed reports never become the short reply', () => {
  const data = { summary: 'The lab is prepared. Execution still needs your approval.', leads: [], tasks: [], deadEnds: [], nextSteps: [] }
  for (const text of [wrap(data), '```kraclr-result\n' + JSON.stringify(data) + '\n```',
    '```\nkraflr-result\n' + JSON.stringify(data) + '\n```', '```json\n' + JSON.stringify(data) + '\n```',
    JSON.stringify(data), '~~~kraflr-result\n' + JSON.stringify(data) + '\n~~~']) {
    const decoded = decodeReport(text)
    assert.equal(decoded.structured, true, text)
    assert.equal(decoded.summary, data.summary)
    assert.equal(decoded.reply, data.summary)
    assert.doesNotMatch(decoded.reply, /kraflr-result|"leads"|```/)
  }
  assert.equal(decodeReport('```\nkraflr-result\n{"summary": broken\n```').structured, false)
  assert.doesNotMatch(plainReply('I saved the lab files.\n```kraflr-result\n{"summary": broken'), /summary|kraflr|```/)
  assert.doesNotMatch(plainReply('```\nkraflr-result\n{"summary": broken'), /"summary"|```/)
})

test('a permission wait beyond ten minutes stays active until explicit cancellation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const nativeTimeout = AbortSignal.timeout
  AbortSignal.timeout = (milliseconds: number) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('Virtual timeout')), milliseconds)
    return controller.signal
  }
  t.after(() => { AbortSignal.timeout = nativeTimeout })
  const store = openStore(':memory:')
  const panel = store.createPanel({ name: 'Long approval', type: 'source' })
  store.saveScope(panel.id, 0, { ...emptyScope, repository: 'https://example.test/source', revision: 'v1' })
  const parent = session(panel.id, true)
  let signal: AbortSignal | undefined
  const team = createResearchTeam(store, { list: () => [parent], researchTurn(_panel, _agent, _prompt, _version, stop) {
    signal = stop
    return new Promise<string>((_resolve, reject) => stop.addEventListener('abort', () => reject(new Error('Stopped')), { once: true }))
  } })
  try {
    const run = team.start(panel.id, 'Wait for the researcher’s tool decision.', randomUUID())
    assert.ok(signal)
    t.mock.timers.tick(11 * 60_000)
    await tick()
    assert.equal(signal.aborted, false)
    assert.equal(store.readResearchRun(panel.id, run.id).status, 'running')
    team.cancel(panel.id, run.id)
    assert.equal((await finished(store, panel.id, run.id)).status, 'interrupted')
  } finally { await team.close(); store.close() }
})

test('workers act only on tasks the parent assigns, and can exchange one bounded follow-up round with the parent', async () => {
  const store = openStore(':memory:')
  const panel = store.createPanel({ name: 'Required collaboration', type: 'source' })
  store.saveScope(panel.id, 0, { ...emptyScope, repository: 'https://example.test/source', revision: 'v1' })
  const parent = session(panel.id, true), worker = session(panel.id, false), away = session(randomUUID(), false)
  const calls: string[] = []
  let parentCalls = 0
  const team = createResearchTeam(store, { list: () => [parent, worker, away], async researchTurn(_panel, id, prompt) {
    calls.push(id)
    if (id === worker.id) return 'FULL_WORKER_TRANSCRIPT_ONLY_' + 'x'.repeat(20_000) + '\n' + wrap({ summary: 'The independent review checked the stated assumptions.', leads: [], tasks: [] })
    parentCalls++
    if (parentCalls === 1) return wrap({ summary: 'The source notes need independent review.', leads: [], tasks: [{ worker: 'Reviewer', objective: 'Independently review the notes.' }] })
    assert.match(prompt, /independent review checked/)
    assert.doesNotMatch(prompt, /FULL_WORKER_TRANSCRIPT_ONLY/)
    return wrap({ summary: 'Parent reviewed the returned worker results.', leads: [], tasks: [{ worker: 'Reviewer', objective: 'Check one remaining control assumption.' }] })
  } })
  try {
    const run = team.start(panel.id, 'Review the synthetic research notes together.', randomUUID())
    const done = await finished(store, panel.id, run.id)
    assert.equal(done.status, 'completed')
    assert.deepEqual(calls, [parent.id, worker.id, parent.id, worker.id, parent.id])
    assert.deepEqual(done.tasks.map(item => item.round), [1, 2])
    assert.equal(done.tasks[0]?.automatic, false)
    assert.match(done.tasks[0]?.fullReply ?? '', /FULL_WORKER_TRANSCRIPT_ONLY/)
    assert.match(done.nextSteps.join(' '), /two-round collaboration limit/)
  } finally { await team.close(); store.close() }
})

test('Cline distinguishes the current free promotion from a similarly named catalog route and confirms native selection', async (t) => {
  const stdin = new PassThrough(), stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill() { stdout.end(); stdin.end(); child.emit('close', 0); return true } })
  let current = 'nvidia/nemotron-3.5-super-vl:free'
  const selected: string[] = []
  let buffer = ''
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let end: number
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1)
      if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} } })
      else if (message.method === 'session/new') send({ id: message.id, result: { sessionId: 'fixture_promotion' } })
      else if (message.method === 'session/set_config_option') {
        if (message.params.configId === 'model') { current = message.params.value; selected.push(current) }
        send({ id: message.id, result: { configOptions: [
          { id: 'auto_approve', name: 'Approval', type: 'boolean', currentValue: false },
          { id: 'provider', name: 'Provider', type: 'select', currentValue: 'cline', options: [{ value: 'cline', name: 'Cline' }] },
          { id: 'model', name: 'Model', type: 'select', currentValue: current, options: [{ value: 'nvidia/nemotron-3.5-super-vl:free', name: 'Catalog route' }] },
        ] } })
      }
    }
  })
  const worker = await openClineWorker({ executable: 'fixture', cwd: process.cwd(), env: {}, signal: new AbortController().signal, onSaved() {},
    spawnProcess: (() => child) as unknown as typeof spawn,
    freeModels: async () => [{ id: 'cline-free/nemotron-3.5-super-vl', name: 'Current Cline free promotion' }],
  })
  t.after(() => worker.close())
  assert.equal(worker.modelSelectionRequired, true)
  assert.match(worker.models().notice ?? '', /free promotion/)
  await worker.selectModel('cline-free/nemotron-3.5-super-vl')
  assert.equal(worker.modelSelectionRequired, false)
  assert.equal(worker.models().current, 'cline-free/nemotron-3.5-super-vl')
  assert.deepEqual(selected, ['cline-free/nemotron-3.5-super-vl'])
})
