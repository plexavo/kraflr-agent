import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSkillPack, methodologyPack, sourceReviewPack } from './skills.ts'
import { packInstruction, type SkillPack } from '../shared/skills.ts'

/**
 * The research method, installed into a session's own folder rather than pasted into its instructions: the agent reads the
 * part it needs when it needs it, and the version and hash go on the session record so an old investigation can be read
 * against the method it was actually given rather than the one in the repository today.
 *
 * Every agent kind gets it: the native panes (Claude Code, Cline) install it while they prepare their launch arguments,
 * and OpenCode, which is driven through its local API and writes its instruction file elsewhere, installs it there.
 * Leaving one adapter out would have meant an investigation whose method depended on which pane picked up the work.
 */
export const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
let cached: SkillPack | undefined, loaded = false

/** The pack itself, read once per runtime. Undefined when the folder is missing, which is never fatal. */
export async function methodology(root: string): Promise<SkillPack | undefined> {
  if (!loaded) { loaded = true; cached = await loadSkillPack(join(root, 'skills', methodologyPack)).catch(() => undefined) }
  return cached
}

async function writePack(pack: SkillPack, cwd: string, name: string) {
  const folder = join(cwd, name)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await mkdir(join(folder, 'references'), { recursive: true, mode: 0o700 })
  for (const file of pack.files) await writeFile(join(folder, ...file.path.split('/')), file.body, { mode: 0o600 })
}

/** Writes the pack into `cwd` and returns the instruction lines that point at it, or '' when there is no pack. */
export async function installMethodology(root: string, cwd: string, source = false): Promise<string> {
  const pack = await methodology(root)
  if (!pack) return ''
  await writePack(pack, cwd, methodologyPack)
  const review = source ? await loadSkillPack(join(root, 'skills', sourceReviewPack)).catch(() => undefined) : undefined
  if (!review) return packInstruction(pack, methodologyPack)
  await writePack(review, cwd, sourceReviewPack)
  return packInstruction(pack, methodologyPack) + `\nThis is an open source review: also read ${sourceReviewPack}/SKILL.md (version ${review.version}) before you fetch or read any code, and follow it.`
}
