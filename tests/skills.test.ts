import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSkill, skillMessage } from '../shared/skills.ts'
import { loadSkills } from '../server/skills.ts'

test('a skill parses its optional frontmatter, uses the first paragraph for a missing description, and refuses a bad id', () => {
  const full = parseSkill('lead-discipline', '---\nname: Lead discipline\ndescription: Keep records current\n---\n\nRecord as you go.\n')!
  assert.equal(full.name, 'Lead discipline'); assert.equal(full.description, 'Keep records current'); assert.match(full.body, /Record as you go/)

  const plain = parseSkill('bare', 'A short reminder paragraph.\n\nThen more detail follows below.')!
  assert.equal(plain.name, 'bare'); assert.match(plain.description, /A short reminder paragraph/); assert.match(plain.body, /A short reminder paragraph/)

  // Frontmatter without matching close falls through to body parsing: the whole file is the body.
  const noClose = parseSkill('noclose', '---\nname: broken\n\nBody here.')!
  assert.match(noClose.body, /Body here/)

  // Empty body → not a skill.
  assert.equal(parseSkill('empty', '---\nname: x\n---\n'), undefined)
  // Bad id → not a skill.
  assert.equal(parseSkill('../etc/passwd', 'content'), undefined)
  assert.equal(parseSkill('Has Spaces', 'content'), undefined)

  // Message wraps the body with a researcher preamble naming the skill, so the agent knows what it is.
  const msg = skillMessage(full)
  assert.match(msg, /adding the skill "Lead discipline"/); assert.match(msg, /Record as you go/)
})

test('loadSkills reads .md files from one or two folders; the user folder shadows a bundled skill with the same id', async (t) => {
  const bundled = await mkdtemp(join(tmpdir(), 'kraflr-skills-bundled-'))
  const user = await mkdtemp(join(tmpdir(), 'kraflr-skills-user-'))
  t.after(() => rm(bundled, { recursive: true, force: true }))
  t.after(() => rm(user, { recursive: true, force: true }))

  await writeFile(join(bundled, 'alpha.md'), '---\nname: Alpha bundled\n---\nFrom the bundled set.')
  await writeFile(join(bundled, 'beta.md'), '---\nname: Beta\n---\nBeta body.')
  await writeFile(join(bundled, 'README.txt'), 'not a skill — wrong extension, ignored')
  await writeFile(join(user, 'alpha.md'), '---\nname: Alpha overridden\n---\nResearcher\'s own alpha.')
  await writeFile(join(user, 'gamma.md'), '---\nname: Gamma\n---\nAdded locally.')

  const skills = await loadSkills(bundled, user)
  const byId = Object.fromEntries(skills.map((skill) => [skill.id, skill]))
  assert.deepEqual(Object.keys(byId).sort(), ['alpha', 'beta', 'gamma'])
  assert.equal(byId.alpha!.name, 'Alpha overridden', 'the user folder shadows the bundled skill with the same id')
  assert.match(byId.alpha!.body, /Researcher's own alpha/)
  assert.equal(byId.beta!.name, 'Beta')
  assert.equal(byId.gamma!.name, 'Gamma')

  // A missing user folder is fine: just the bundled set.
  const bundledOnly = await loadSkills(bundled, join(user, 'does-not-exist'))
  assert.deepEqual(bundledOnly.map((skill) => skill.id).sort(), ['alpha', 'beta'])
  assert.equal(bundledOnly.find((skill) => skill.id === 'alpha')!.name, 'Alpha bundled')

  // A missing bundled folder is also fine (empty library).
  assert.deepEqual(await loadSkills(join(bundled, 'gone')), [])
})
