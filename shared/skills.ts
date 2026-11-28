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
