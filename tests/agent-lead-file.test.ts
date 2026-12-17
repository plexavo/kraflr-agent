import assert from 'node:assert/strict'
import test from 'node:test'
import { parseFileFlags } from '../cli/agent-lead.ts'

test('--file payload: a flat JSON object of strings becomes the flags, free of shell quoting', () => {
  const flags = parseFileFlags('lead', JSON.stringify({ title: `It's an "admin" path`, why: 'a; b' }))
  assert.deepEqual(flags, { title: `It's an "admin" path`, why: 'a; b' })
})

test('--file payload: invalid JSON, a non-object and a non-string field are all refused with an actionable message', () => {
  assert.throws(() => parseFileFlags('lead', '{not json'), /lead\.json must be valid JSON/)
  assert.throws(() => parseFileFlags('confirm', '[]'), /confirm\.json must be a flat JSON object/)
  assert.throws(() => parseFileFlags('kill', 'null'), /kill\.json must be a flat JSON object/)
  assert.throws(() => parseFileFlags('lead', '"just a string"'), /lead\.json must be a flat JSON object/)
  assert.throws(() => parseFileFlags('lead', JSON.stringify({ title: 'x', why: { nested: true } })), /field "why" must be a plain text value/)
  assert.throws(() => parseFileFlags('lead', JSON.stringify({ lines: 10 })), /field "lines" must be a plain text value/)
})

test('--file payload: an empty object is fine, it just adds no flags', () => {
  assert.deepEqual(parseFileFlags('kill', '{}'), {})
})
