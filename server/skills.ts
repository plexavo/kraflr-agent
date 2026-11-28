import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { parseSkill, type Skill } from '../shared/skills.ts'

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
