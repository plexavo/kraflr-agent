import type { ResearchLead } from './research-run.ts'

export const evidenceIdPattern = '^[a-f0-9-]{36}:(?:[0-9]{1,2}|source)$'
export const leadStatuses = ['open', 'closed'] as const
export type LeadStatus = typeof leadStatuses[number]
export const evidenceTags = ['general', 'lead', 'killed_lead', 'finding'] as const
export type EvidenceTag = typeof evidenceTags[number]
export const evidenceTagLabels: Record<EvidenceTag, string> = {
  general: 'General', lead: 'Lead', killed_lead: 'Killed Lead', finding: 'Finding',
}
/** Severity, chosen when a lead moves to Findings. Not CVSS — one of four buckets the researcher's own triage reads at a glance. */
export const severities = ['critical', 'high', 'medium', 'low'] as const
export type Severity = typeof severities[number]
export const severityLabels: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }
export interface EvidencePage {
  leads: EvidenceSummary[]
  more: boolean
  counts: Record<EvidenceTag, number>
}

export interface EvidenceSummary {
  id: string
  title: string
  path: string
  startLine: number
  endLine: number
  scopeVersion: number
  status: LeadStatus
  tag: EvidenceTag
  severity?: Severity | null
  createdAt: string
}

export function isOpenLead(item: Pick<EvidenceSummary, 'status' | 'tag'>) {
  return item.status === 'open' && item.tag === 'lead'
}

export interface LeadReview {
  version: number
  status: LeadStatus
  note: string
  nextAction: string
  savedAt: string
  tag?: EvidenceTag | null
  severity?: Severity | null
}

/** How the note of a Finding an agent confirmed itself begins, so it is never shown as the researcher's own acceptance. */
export const agentConfirmed = 'Confirmed by '
/** The same for a lead an agent ruled out itself. */
export const agentKilled = 'Killed by '
/**
 * A lead an agent has asked to close, with a checkpoint behind it. The lead stays open until the researcher decides, so
 * nothing is ever quietly abandoned: the agent's account of what it tried is attached to the lead where they will read it.
 */
export const agentClosureRequested = 'Closure requested by '
/** The researcher's refusal of such a request, which returns the lead to ordinary open work. */
export const closureRejected = 'Closure rejected by the researcher'

/** The pending closure request on a lead, if its latest decision is one and nobody has acted on it yet. */
export function closureRequest(item: Pick<EvidenceSummary, 'status' | 'tag'>, reviews: LeadReview[]) {
  const latest = reviews[0]
  if (!latest || !isOpenLead(item)) return undefined
  return latest.note.startsWith(agentClosureRequested) ? latest : undefined
}

/** The agent's confirmation that made this lead a Finding, if that is how it got there (not the researcher, not an approved test). Reviews are newest first. */
export function confirmationNote(reviews: LeadReview[]) {
  let promoted: LeadReview | undefined
  for (const review of reviews) { if (review.tag !== 'finding') break; promoted = review }
  return promoted?.note.startsWith(agentConfirmed) ? promoted : undefined
}

export type SaveLeadReview = Omit<LeadReview, 'version' | 'savedAt'> & { expectedVersion: number }

/** The severity of a Finding is carried on the review that moved it there, from the researcher's manual acceptance or the agent's `kraflr agent confirm --severity`. */
export function findingSeverity(reviews: LeadReview[]): Severity | undefined {
  for (const review of reviews) {
    if (review.tag !== 'finding') return undefined
    if (review.severity) return review.severity
  }
  return undefined
}

export interface EvidenceLead extends EvidenceSummary, Omit<ResearchLead, 'id'> {
  runId: string
  origin: 'research' | 'source'
  agent: string
  objective: string
  summary: string
  deadEnds: string[]
  nextSteps: string[]
  reviews: LeadReview[]
  hasAcceptedFinding: boolean
}
