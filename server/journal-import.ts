import { journalLabels, journalTypes, type JournalType } from '../shared/journal.ts'

/** A record the importer recognised, before validation. */
export interface ImportedRecord { type: JournalType; heading: string; flags: Record<string, string> }

const byLabel = new Map<string, JournalType>(journalTypes.flatMap((type) => [
  [type, type], [type.replace(/_/g, ' '), type], [type.replace(/_/g, '-'), type], [journalLabels[type].toLowerCase(), type],
] as [string, JournalType][]))

/** The type a heading names, if it names one: `## anomaly`, `## Application profile`, `## Anomaly: the export route`. */
function typeFromHeading(heading: string): JournalType | undefined {
  const text = heading.replace(/^#+\s*/, '').trim().toLowerCase()
  const head = (text.split(/[:–—-]/)[0] ?? '').trim()
  return byLabel.get(head) ?? byLabel.get(text)
}

/**
 * Reads research notes somebody already wrote into journal records, so moving an investigation into Kraflr does not mean
 * retyping it. The format is the one people write anyway: a heading naming the record type, then `- field: value` lines.
 *
 *     ## Anomaly: the export route returns 200 for other accounts
 *     - what: GET /api/export?id=7 as user A returned 200 with account 7's CSV.
 *     - unexpected: The profile says the service layer filters by owner.
 *     - explanation: The filter is missing on the export path.
 *     - explanation: Account 7 is a shared demo account.
 *     - relevance: Any signed-in user could read another account's data.
 *     - confidence: medium
 *     - next question: Which account does this cookie authenticate as?
 *
 * A repeated field adds a line rather than replacing what came before, matching the flags. Text under a heading that names
 * no field is kept as a trailing note so nothing in the file is silently dropped. Nothing here writes to the database; the
 * caller validates each record exactly as if an agent had typed it, and reports what did not pass.
 */
export function parseJournalMarkdown(text: string): { records: ImportedRecord[]; problems: string[] } {
  const records: ImportedRecord[] = [], problems: string[] = []
  let current: ImportedRecord | undefined, lastField = '', loose: string[] = []

  /** Text that followed a field but belonged to it: a wrapped line, or a second paragraph of the same answer. */
  const flush = () => {
    const extra = loose.join('\n').trim()
    loose = []
    if (!extra || !current) return
    if (lastField) current.flags[lastField] = (current.flags[lastField] + '\n' + extra).trim()
  }
  const close = () => {
    if (!current) { loose = []; return }
    flush()
    records.push(current)
    current = undefined; lastField = ''
  }

  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd()
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      close()
      const type = typeFromHeading(heading[2]!)
      if (!type) {
        // A top-level heading is the document's own title, not a record somebody failed to write. Anything deeper that
        // names no type is a section that will be dropped, and the researcher should hear about it.
        if (heading[1]!.length > 1) problems.push(`"${heading[2]!.slice(0, 80)}" does not name a record type, so its section was skipped. Use one of: ${journalTypes.join(', ')}.`)
        continue
      }
      current = { type, heading: heading[2]!.slice(0, 120), flags: {} }
      continue
    }
    if (!current) continue
    // `- field: value`, `* field: value`, or a bare `field: value` line.
    const field = /^\s*(?:[-*+]\s+)?\*{0,2}([A-Za-z][A-Za-z0-9 _-]{1,40})\*{0,2}\s*:\s*(.*)$/.exec(line)
    if (field) {
      flush()
      const name = field[1]!.trim().toLowerCase().replace(/\s+/g, '-')
      const value = field[2]!.trim()
      current.flags[name] = current.flags[name] ? current.flags[name] + '\n' + value : value
      lastField = name
      continue
    }
    if (line.trim()) loose.push(line.trim())
  }
  close()
  if (!records.length && !problems.length) {
    problems.push('Nothing to import: no heading in the file names a record type. Start each section with a heading such as "## Anomaly" or "## Application profile".')
  }
  return { records, problems }
}
