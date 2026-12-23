import { accessLabels, researchLabels } from '../shared/research.ts'
import { confirmationNote, evidenceTagLabels, findingSeverity, severityLabels } from '../shared/evidence.ts'
import type { EvidenceLead } from '../shared/evidence.ts'
import { journalLabels, journalTypes, proofLevelLabels, stopReasonLabels } from '../shared/journal.ts'
import { stageLabels } from '../shared/investigation.ts'
import { coverageOutcomes, coverageOutcomeLabels, openCoverageOutcomes } from '../shared/coverage.ts'
import type { ResearchStore } from './db.ts'

const fence = (text: string) => '```\n' + text.replace(/```/g, "'''").trimEnd() + '\n```'
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Every lead with a tag, newest first, across pages. */
function allWithTag(store: ResearchStore, panelId: string, tag: 'finding' | 'killed_lead' | 'lead') {
  const ids: string[] = []
  for (let offset = 0; offset < 500; offset += 25) {
    const page = store.listEvidence(panelId, offset, tag)
    ids.push(...page.leads.map((lead) => lead.id))
    if (!page.more) break
  }
  return ids.map((id) => store.readEvidence(panelId, id))
}

/**
 * The write-up of a panel as it stands: what was in scope, each Finding with the note that made it one (the researcher's, or an agent's own
 * confirmation, labelled apart) and everything the agents attached, the leads that were ruled out and why, and how many are still open. `appendix` is extra evidence the caller holds (the
 * requests an agent made, for a web test).
 */
/**
 * Whether a Finding has been checked by somebody other than whoever claimed it. Three things count, because the gate has to
 * be satisfiable in every real situation rather than only the tidy one:
 *
 * - a `review` record from another session, which is what the method asks for;
 * - the older second-opinion mechanism, a `Challenge by`/`Verify by` note from another agent;
 * - the researcher's own acceptance, which is a human reading the evidence and is the whole point of the exercise.
 *
 * Only a Finding an agent confirmed by itself can fail this, and age makes no difference to whether it is true: a claim
 * nobody has tried to break is a claim nobody has tried to break, whether it was recorded today or last month.
 */
export function independentReview(store: ResearchStore, panelId: string, lead: EvidenceLead) {
  const confirmed = confirmationNote(lead.reviews)
  if (!confirmed) return { reviewed: true as const, by: 'the researcher', detail: 'Accepted by the researcher.' }
  const second = lead.reviews.find((review) => /^(?:Challenge|Verify) by .{1,80}?: (?:holds|confirmed)\./.test(review.note))
  if (second) return { reviewed: true as const, by: 'a second agent', detail: oneLine(second.note).slice(0, 300) }
  const record = store.listJournal(panelId, 'review', lead.scopeVersion, 50)
    .find((item) => item.payload.subject === lead.id)
  if (record) {
    return { reviewed: record.payload.verdict === 'upheld', by: record.agentLabel, verdict: record.payload.verdict,
      detail: `${record.agentLabel} (${record.payload.reviewerKind}) found it ${record.payload.verdict.replace('_', ' ')}. Strongest alternative considered: ${oneLine(record.payload.strongestAlternative).slice(0, 300)}` }
  }
  return { reviewed: false as const, by: 'nobody',
    detail: 'No independent review. The session that claimed it is the only one that has examined it. The researcher can settle this by accepting it with their own evidence, or a second session can record a review.' }
}

/** The agent-confirmed Findings nothing has checked yet, which is what the review gate reads. */
export function unreviewedFindings(store: ResearchStore, panelId: string) {
  return allWithTag(store, panelId, 'finding')
    .filter((lead) => !independentReview(store, panelId, lead).reviewed)
}

export function buildReport(store: ResearchStore, panelId: string, appendix: string[] = []) {
  const panel = store.readPanel(panelId), scope = panel.scopeHistory[0]
  const findings = allWithTag(store, panelId, 'finding'), killed = allWithTag(store, panelId, 'killed_lead'), open = allWithTag(store, panelId, 'lead')
  const lines: string[] = [`# Security research report: ${panel.name}`, '', `Generated ${new Date().toISOString()} by Kraflr. Scope revision ${panel.scopeVersion}.`, '', '## Scope', '',
    `- Type: ${researchLabels[panel.type]}`, `- Target: ${scope?.targetName || panel.name}`]
  if (scope) {
    if (panel.type === 'web') lines.push(`- Authorized targets: ${scope.webTargets.split(/[\n,;]+/).map((item) => item.trim()).filter(Boolean).join(', ') || 'none saved'}`, `- Rules of engagement: ${scope.roeReference ? scope.roeReference + ' · ' : ''}${oneLine(scope.notes).slice(0, 600) || 'see the reference'}`)
    else lines.push(`- Source: ${scope.repository || 'not set'}${scope.revision ? ' @ ' + scope.revision : ''}`, ...(scope.resolvedCommit ? [`- Commit tested: ${scope.resolvedCommit}`] : []))
    lines.push(`- Access: ${accessLabels[scope.accessMode]}`, ...(scope.restrictions.trim() ? [`- Restrictions: ${oneLine(scope.restrictions).slice(0, 400)}`] : []))
  }
  lines.push('', `## Findings (${findings.length})`, '')
  if (!findings.length) lines.push('No lead has been accepted as a Finding.', '')
  findings.forEach((lead, index) => {
    // An agent's own confirmation is labelled as such, never as the researcher's evidence.
    const confirmed = confirmationNote(lead.reviews), note = confirmed ?? lead.reviews.find((review) => review.tag === 'finding') ?? lead.reviews[0]
    const severity = findingSeverity(lead.reviews)
    lines.push(`### ${index + 1}. ${lead.title}`, '', `- Severity: ${severity ? severityLabels[severity] : 'not set'}`, `- Location: ${lead.path}${panel.type === 'web' ? '' : `:${lead.startLine}–${lead.endLine}`}`, `- Scope revision: ${lead.scopeVersion}${lead.commit ? ` · commit ${lead.commit}` : ''}`, `- Found by: ${lead.agent}`)
    if (lead.plainExplanation) lines.push('', '**In plain English.**', '', lead.plainExplanation)
    if (lead.security) lines.push('', `**Hypothesis.** ${lead.security.hypothesis}`, '', `**Attack path.** ${lead.security.attackPath}`, '', `**Impact.** ${lead.security.impact}`)
    if (lead.explanation) lines.push('', '**Technical detail — what the agent observed.**', '', lead.explanation)
    const checked = independentReview(store, panelId, lead)
    lines.push(`- Independent review: ${checked.reviewed ? 'yes, by ' + checked.by : 'none'}`)
    if (note?.note) lines.push('', confirmed ? `**Agent-confirmed (${note.savedAt}), not independently checked.**` : `**Researcher's evidence (accepted ${note.savedAt}).**`, '', note.note)
    lines.push('', `**Independent review.** ${checked.detail}`)
    const extra = lead.reviews.filter((review) => review !== note && review.note)
    if (extra.length) lines.push('', '**Review history.**', '', ...extra.map((review) => `- ${review.savedAt}: ${oneLine(review.note).slice(0, 1200)}`))
    if (lead.evidence?.length) lines.push('', '**Cited source.**', '', fence(lead.evidence.map((line, i) => `${lead.startLine + i}  ${line}`).join('\n')))
    lines.push('')
  })
  lines.push(`## Ruled out (${killed.length})`, '')
  for (const lead of killed.slice(0, 40)) lines.push(`- ${lead.title} (${lead.path}) — ${oneLine(lead.reviews[0]?.note ?? '').slice(0, 300) || 'no reason recorded'}`)
  if (!killed.length) lines.push('Nothing was ruled out.')
  lines.push('', `## Still open (${open.length})`, '', ...open.slice(0, 40).map((lead) => `- ${lead.title} (${lead.path}) · ${evidenceTagLabels[lead.tag]}`))
  if (!open.length) lines.push('No open leads.')
  // Said once, plainly, where a reader cannot miss it. A report that presents an unchecked agent claim as settled is worse
  // than one that says which claims are unchecked.
  const unreviewed = findings.filter((lead) => !independentReview(store, panelId, lead).reviewed)
  if (unreviewed.length) {
    lines.push('', `## Not independently reviewed (${unreviewed.length})`, '',
      'Each of these was confirmed by the session that found it, and nobody else has tried to break it. Treat them as claims, not conclusions.', '',
      ...unreviewed.map((lead) => `- ${lead.title} (${lead.path}) — found and confirmed by ${lead.agent}`))
  }
  // What the method actually produced, so a reader can tell a thorough investigation from a lucky one.
  const counts = store.journalCounts(panelId)
  if (counts.total) {
    const stage = store.readStage(panelId)
    lines.push('', '## Investigation record', '', `- Stage: ${stageLabels[stage.stage]}${stage.reason ? ` — ${oneLine(stage.reason).slice(0, 300)}` : ''}`,
      `- Proof level reached: ${proofLevelLabels[(panel.proofLevel ?? 1) as 0 | 1 | 2]}`,
      ...journalTypes.filter((type) => counts[type]).map((type) => `- ${journalLabels[type]}: ${counts[type]}`))
    const lastCheckpoint = store.listJournal(panelId, 'checkpoint', panel.scopeVersion, 1)[0]
    if (lastCheckpoint) {
      lines.push('', '**Where the work stopped, in the agents’ own words.**', '',
        `- Investigated: ${oneLine(lastCheckpoint.payload.investigated).slice(0, 1200)}`,
        `- Verified: ${oneLine(lastCheckpoint.payload.verified).slice(0, 1200)}`,
        `- Ruled out: ${oneLine(lastCheckpoint.payload.rejected).slice(0, 1200)}`,
        `- Still unknown: ${oneLine(lastCheckpoint.payload.unknown).slice(0, 1200)}`,
        `- Reason given: ${oneLine(lastCheckpoint.payload.reason).slice(0, 600)} (${stopReasonLabels[lastCheckpoint.payload.stopReason]})`)
    }
  }
  // What was reviewed, clean surfaces included — so a reader can tell "reviewed and cleared" from "nobody looked",
  // and see what the ledger still has open.
  const coverage = store.listCoverage(panelId, panel.scopeVersion)
  if (coverage.length) {
    const open = coverage.filter((row) => openCoverageOutcomes.includes(row.outcome)).length
    lines.push('', `## Coverage (${coverage.length})`, '',
      'What was assessed, not only what was found.' + (open ? ` **${open} still open** (needs follow-up or an unresolved proof gap).` : ''))
    for (const outcome of coverageOutcomes) {
      const rows = coverage.filter((row) => row.outcome === outcome)
      if (!rows.length) continue
      lines.push('', `### ${coverageOutcomeLabels[outcome]} (${rows.length})`, '',
        ...rows.map((row) => `- ${row.surface} · ${row.riskArea}${row.evidence ? ` — ${oneLine(row.evidence).slice(0, 300)}` : ''}`))
    }
  }
  if (appendix.length) lines.push('', '## Recorded activity', '', ...appendix)
  lines.push('')
  return lines.join('\n')
}
