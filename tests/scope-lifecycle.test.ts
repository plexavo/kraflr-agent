import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import type { IPty } from 'node-pty'
import { createAgentTerminals } from '../server/agent-terminals.ts'
import { openStore } from '../server/db.ts'
import { emptyScope } from '../shared/research.ts'

test('scope changes stop only the affected panel’s native agents and block old-scope input and resume', async (t) => {
  const temp = await realpath(tmpdir())
  const directory = await mkdtemp(join(temp, 'kraflr-scope-runtime-'))
  const store = openStore(':memory:')
  const processes: { killed: number; writes: string[] }[] = []
  let serverCloses = 0
  let gate: Promise<void> | undefined
  let release = () => {}
  let entered = () => {}
  const terminals = createAgentTerminals(directory, store, {
    stopTerminal: async (terminal) => { terminal.kill() },
    resolveAgent: () => 'fixture.exe',
    async startPrivateOpenCode() {
      entered()
      await gate
      let closed = false
      return { url: 'http://127.0.0.1:0', credentials: { OPENCODE_SERVER_USERNAME: 'fixture', OPENCODE_SERVER_PASSWORD: 'fixture' },
        async close() { if (!closed) serverCloses++; closed = true },
        async request() { return { data: { id: `ses_${randomUUID()}` } } },
      }
    },
    spawn() {
      const state = { killed: 0, writes: [] as string[] }
      processes.push(state)
      let exited = (_event: { exitCode: number }) => {}
      return { onData: () => ({ dispose() {} }), onExit(callback: typeof exited) { exited = callback; return { dispose() {} } },
        write(text: string) { state.writes.push(text) }, resize() {}, kill() { state.killed++; exited({ exitCode: 0 }) },
      } as unknown as IPty
    },
  })
  t.after(async () => {
    await terminals.close()
    store.close()
    const resolved = await realpath(directory)
    if (/^kraflr-scope-runtime-[^\\/]+$/.test(relative(temp, resolved))) await rm(resolved, { recursive: true, force: true })
  })
  const panel = store.createPanel({ name: 'Export review', type: 'source' })
  const other = store.createPanel({ name: 'Separate review', type: 'source' })
  const scope = { ...emptyScope, targetName: 'Synthetic export', repository: 'https://example.test/export', revision: 'v1' }
  const size = { cols: 100, rows: 26 }
  await assert.rejects(terminals.start(store.readPanel(panel.id), { ...size, kind: 'opencode' }), /scope/)
  store.saveScope(panel.id, 0, scope)
  store.saveScope(other.id, 0, scope)
  const parent = await terminals.start(store.readPanel(panel.id), { ...size, kind: 'opencode' })
  const manual = await terminals.start(store.readPanel(panel.id), { ...size, kind: 'cline' })
  const away = await terminals.start(store.readPanel(other.id), { ...size, kind: 'cline' })
  terminals.input(panel.id, parent.id, 'review\r')
  store.saveScope(panel.id, 0, scope) // Idempotent retry of the same content.
  assert.equal(terminals.list().find(({ id }) => id === parent.id)?.state, 'running')
  assert.throws(() => store.saveScope(panel.id, 0, { ...scope, notes: 'Conflicting draft.' }), /another tab/)
  assert.equal(processes[0]?.killed, 0)
  store.saveScope(panel.id, 1, { ...scope, restrictions: 'Review only the preview route.' })
  assert.deepEqual(processes.map(({ killed }) => killed), [1, 1, 0])
  assert.equal(serverCloses, 1)
  assert.equal(terminals.list().find(({ id }) => id === parent.id)?.state, 'exited')
  assert.equal(terminals.list().find(({ id }) => id === manual.id)?.state, 'exited')
  assert.equal(terminals.list().find(({ id }) => id === away.id)?.state, 'running')
  assert.match(terminals.list().find(({ id }) => id === parent.id)?.detail ?? '', /scope changed/)
  assert.throws(() => terminals.input(panel.id, parent.id, 'continue\r'), /stopped/)
  assert.deepEqual(processes[0]?.writes, ['review\r'])
  await assert.rejects(terminals.resume(store.readPanel(panel.id), parent.id, size), /earlier scope/)
  assert.throws(() => store.assignAgentParent(panel.id, parent.id), /scope/)
  // Scope revision changes while a new CLI server is still starting.
  const started = new Promise<void>((resolve) => { entered = resolve })
  gate = new Promise<void>((resolve) => { release = resolve })
  const opening = terminals.start(store.readPanel(panel.id), { ...size, kind: 'opencode' })
  await started
  store.saveScope(panel.id, 2, { ...scope, restrictions: 'Only the patched revision.', revision: 'v2' })
  release()
  await assert.rejects(opening, /scope/)
  assert.equal(processes.length, 3)
  assert.equal(serverCloses, 2)
  assert.equal(store.listSavedAgents().length, 3)
})

test('failed managed OpenCode startup cannot fall back to an unmanaged terminal', async (t) => {
  const temp = await realpath(tmpdir())
  const directory = await mkdtemp(join(temp, 'kraflr-fail-closed-'))
  const store = openStore(':memory:')
  let spawned = false
  const terminals = createAgentTerminals(directory, store, {
    resolveAgent: () => 'fixture.exe',
    async startPrivateOpenCode() { throw new Error('Synthetic connection failure.') },
    spawn() { spawned = true; throw new Error('Must not reach native spawn.') },
  })
  t.after(async () => {
    await terminals.close()
    store.close()
    const resolved = await realpath(directory)
    if (/^kraflr-fail-closed-[^\\/]+$/.test(relative(temp, resolved))) await rm(resolved, { recursive: true, force: true })
  })
  const panel = store.createPanel({ name: 'Startup failure', type: 'source' })
  store.saveScope(panel.id, 0, { ...emptyScope, targetName: 'Synthetic', repository: 'https://example.test/repo', revision: 'v1' })
  await assert.rejects(terminals.start(store.readPanel(panel.id), { kind: 'opencode', cols: 100, rows: 26 }), /managed API/)
  assert.equal(spawned, false)
  assert.equal(store.listSavedAgents().length, 0)
})
