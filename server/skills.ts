import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { parseSkill, type Skill, type SkillPack } from '../shared/skills.ts'

/** The bundled methodology pack's folder name, under `skills/`. */
export const methodologyPack = 'kraflr-methodology'
/** Added beside the method for open source reviews. */
export const sourceReviewPack = 'kraflr-source-review'

/**
 * Loads a skill folder: `SKILL.md` and every `references/*.md` beside it. The hash covers each file's path and bytes in a
 * fixed order, so the same pack always hashes the same and any edit to any reference changes it.
 */
export async function loadSkillPack(dir: string): Promise<SkillPack | undefined> {
  let main: string
  try { main = await readFile(join(dir, 'SKILL.md'), 'utf8') } catch { return }
  const skill = parseSkill(basename(dir).toLowerCase(), main)
  if (!skill) return
  const version = Number(/^version\s*:\s*(\d{1,4})\s*$/mi.exec(main.split(/^---$/m)[1] ?? '')?.[1] ?? 1)
  const files: SkillPack['files'] = [{ path: 'SKILL.md', body: main.replace(/\r\n/g, '\n') }]
  let references: string[] = []
  try { references = (await readdir(join(dir, 'references'))).filter((name) => extname(name).toLowerCase() === '.md').sort() } catch { /* a pack may have none */ }
  for (const name of references) {
    try {
      const body = await readFile(join(dir, 'references', name), 'utf8')
      if (body.length <= 64_000) files.push({ path: 'references/' + name, body: body.replace(/\r\n/g, '\n') })
    } catch { /* a bad file is skipped, not fatal */ }
  }
  const digest = createHash('sha256')
  for (const file of files) digest.update(file.path).update('\0').update(file.body).update('\0')
  return { id: skill.id, name: skill.name, description: skill.description, version, hash: digest.digest('hex'), files }
}

/**
 * Loads skills from one or more directories. Later directories override earlier ones for the same id,
 * so a researcher can shadow a bundled skill by dropping their own file with the same name in the data folder.
 */
export async function loadSkills(bundledDir: string, userDir?: string): Promise<Skill[]> {
  const bySlug = new Map<string, Skill>()
  for (const dir of userDir ? [bundledDir, userDir] : [bundledDir]) {
    let entries: string[] = []
    try { entries = await readdir(dir) } catch { continue }
    for (const file of entries) {
      if (extname(file).toLowerCase() !== '.md') continue
      const id = basename(file, extname(file)).toLowerCase()
      try {
        const bytes = await readFile(join(dir, file), 'utf8')
        if (bytes.length > 64_000) continue
        const skill = parseSkill(id, bytes)
        if (skill) bySlug.set(id, skill)
      } catch { /* a bad file is skipped, not fatal */ }
    }
  }
  return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name))
}
