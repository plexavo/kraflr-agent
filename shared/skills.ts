/**
 * A skill is a short Markdown file an agent is told to apply from now on, injected by the researcher at any point in the research.
 * Kraflr ships a few starter skills; the researcher can add more as `.md` files in the data folder's `skills/` subdirectory.
 * Skills carry no code: just text handed to the agent, exactly as a prompt.
 */
export interface Skill {
  /** Stable kebab-case id derived from the filename. */
  id: string
  /** Short title shown in the Skills tab. */
  name: string
  /** One sentence summary shown next to the name. */
  description: string
  /** The body sent to the agent when the researcher injects it. */
  body: string
}

/**
 * A methodology pack: a skill folder of `SKILL.md` plus `references/*.md`, installed into a session's own folder so the
 * agent reads the parts it needs with its file tools instead of being handed twenty thousand words at launch.
 *
 * The version and the content hash travel with it. The version is what the researcher reads; the hash is what makes a
 * record answerable later, because "the agent was told the method" means nothing unless you can say which method.
 */
export interface SkillPack {
  id: string
  name: string
  description: string
  /** Bumped by hand when the method changes in a way that matters to a reader of old records. */
  version: number
  /** sha256 over every file in the pack, so two sessions can be compared exactly. */
  hash: string
  /** Served paths relative to the pack folder, `SKILL.md` first. */
  files: { path: string; body: string }[]
}

/** The one line an agent's instructions carry, pointing at the installed pack. */
export function packInstruction(pack: SkillPack, folder: string) {
  return `Kraflr research method, version ${pack.version} (${pack.hash.slice(0, 12)}): read ${folder}/SKILL.md now, before anything else, and follow it. It tells you which of its ${folder}/references/ files to read for the step you are on. ${pack.description}`
}

const slugPattern = /^[a-z0-9][a-z0-9-]{0,79}$/
export const skillIdPattern = slugPattern.source

/** Reads a very small YAML-ish frontmatter (name, description) and the body, or treats the whole file as body. */
export function parseSkill(id: string, text: string): Skill | undefined {
  if (!slugPattern.test(id)) return
  let name = id, description = '', body = text.replace(/\r\n/g, '\n').trim()
  const frontmatter = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(body)
  if (frontmatter) {
    for (const line of frontmatter[1]!.split('\n')) {
      const match = /^(\w+)\s*:\s*(.*)$/.exec(line.trim())
      if (!match) continue
      const key = match[1]!.toLowerCase(), value = match[2]!.trim().replace(/^["']|["']$/g, '')
      if (key === 'name') name = value
      else if (key === 'description') description = value
    }
    body = frontmatter[2]!.trim()
  }
  if (!body) return
  if (!description) {
    // First paragraph as description.
    const first = body.split(/\n\s*\n/)[0]!.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim()
    description = first
  }
  return { id, name: name.slice(0, 100), description: description.slice(0, 500), body: body.slice(0, 20_000) }
}

/** Turns a parsed skill into the message text an agent reads. Names the skill so the agent knows what it is. */
export function skillMessage(skill: Skill): string {
  return `The researcher is adding the skill "${skill.name}" to this session. Apply it from now on, in addition to your existing instructions.\n\n${skill.body}`
}
