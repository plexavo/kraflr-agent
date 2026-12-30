import { z } from 'zod'
import type { AccessMode } from './research.ts'

/**
 * The research journal: the typed records that hold the method. A lead is a hypothesis about a flaw and already has its own
 * store; these are the steps that lead to one and the steps that close one out. Every record is append-only — an edit writes a
 * new version that points at the old one — and every record carries the panel, the scope revision, the session that wrote it
 * and the exact model, so a record stays readable after the conversation that produced it is gone.
 *
 * Validation lives here rather than in the database so the set of record types can grow without a schema migration: SQLite
 * cannot alter a CHECK constraint, and `type` is deliberately a plain validated TEXT column.
 */
export const journalTypes = ['application_profile', 'observation', 'anomaly', 'opportunity',
  'hypothesis', 'experiment', 'checkpoint', 'review', 'proof_gap', 'history_review'] as const
export type JournalType = typeof journalTypes[number]

export const journalLabels: Record<JournalType, string> = {
  application_profile: 'Application profile', observation: 'Observation', anomaly: 'Anomaly',
  opportunity: 'Opportunity', hypothesis: 'Hypothesis', experiment: 'Experiment',
  checkpoint: 'Checkpoint', review: 'Review', proof_gap: 'Proof gap', history_review: 'History review',
}

/** The id prefix each type gets, so an agent can tell what an id refers to and type it back without copying a UUID. */
export const journalPrefixes: Record<JournalType, string> = {
  application_profile: 'prof', observation: 'obs', anomaly: 'anom', opportunity: 'opp',
  hypothesis: 'hyp', experiment: 'exp', checkpoint: 'chk', review: 'rev', proof_gap: 'gap', history_review: 'hist',
}
const prefixToType = new Map(Object.entries(journalPrefixes).map(([type, prefix]) => [prefix, type as JournalType]))
export const journalIdPattern = `^(?:${Object.values(journalPrefixes).join('|')})-[a-f0-9]{8}$`
const journalId = new RegExp(journalIdPattern)
export const isJournalId = (value: string) => journalId.test(value)
export function journalIdType(value: string): JournalType | undefined {
  return isJournalId(value) ? prefixToType.get(value.split('-')[0]!) : undefined
}

/** Where a statement in the application profile came from, and how sure the agent is of it. */
export const statementKinds = ['fact', 'inference', 'unknown'] as const
export type StatementKind = typeof statementKinds[number]
export interface Statement { text: string; kind: StatementKind; source: string }

export const anomalyStatuses = ['new', 'triaged', 'investigating', 'explained', 'rejected', 'promoted', 'deferred'] as const
export const hypothesisResults = ['open', 'supported', 'rejected', 'inconclusive', 'superseded'] as const
export const reviewVerdicts = ['upheld', 'not_upheld', 'unclear'] as const
export const checkpointPurposes = ['pivot', 'closure', 'pause', 'stage'] as const
export type CheckpointPurpose = typeof checkpointPurposes[number]

/**
 * Why work on something stopped. The gate forces a written reason; it must never force endless work, so "low expected value"
 * and "time limit" are first-class answers, not failures.
 */
export const stopReasons = ['scope_restriction', 'safety', 'hypothesis_exhausted', 'low_value', 'time_limit', 'owner_decision'] as const
export type StopReason = typeof stopReasons[number]
export const stopReasonLabels: Record<StopReason, string> = {
  scope_restriction: 'Outside the authorized scope',
  safety: 'Could not be tested safely',
  hypothesis_exhausted: 'Hypothesis exhausted, with evidence',
  low_value: 'Low expected value, with evidence',
  time_limit: 'Time limit reached',
  owner_decision: 'Researcher decided',
}

/** Proof levels. 0 reads, 1 is a harmless differential on the agent's own accounts, 2 is anything stronger and needs the researcher. */
export const proofLevels = [0, 1, 2] as const
export type ProofLevel = typeof proofLevels[number]
export const proofLevelLabels: Record<ProofLevel, string> = {
  0: 'Level 0 · passive reading only',
  1: 'Level 1 · harmless differential on your own accounts',
  2: 'Level 2 · stronger test, researcher-approved',
}

/** The same three levels said to an agent as the ceiling on what it may do, rather than as a list entry. */
export const proofCeilingSaid: Record<ProofLevel, string> = {
  0: 'passive reading only — no test that changes anything, however small',
  1: 'the smallest harmless differential, on accounts and projects you control',
  2: 'stronger tests, each one agreed with me before you run it',
}

/**
 * The proof level work in a panel may reach. The saved access mode is the authority — a read-only scope can never allow a
 * state-changing test, whatever the panel's own setting says — and the panel setting only ever tightens it. An unsaved scope
 * allows nothing but reading.
 *
 * This lives beside the levels themselves because two places need the number: the gate that refuses an experiment above it,
 * and the research prompt that tells the agent what the gate will do. Deriving it twice is how they come to disagree.
 */
export function proofCeilingFrom(accessMode: AccessMode | undefined, panelProofLevel: number | undefined): ProofLevel {
  const fromScope: ProofLevel = !accessMode ? 0 : accessMode === 'read_write' ? 2 : 1
  return Math.min(fromScope, (panelProofLevel ?? 1) as ProofLevel) as ProofLevel
}

const trimmed = (min: number, max: number, what: string) => z.string()
  .transform((value) => value.replace(/\s+/g, ' ').trim())
  .refine((value) => value.length >= min, { message: `${what} must be at least ${min} characters of real content.` })
  .refine((value) => value.length <= max, { message: `${what} must be at most ${max} characters.` })

/** Free text that keeps its line breaks (a request, a response, a command and its output). */
const block = (min: number, max: number, what: string) => z.string()
  .transform((value) => value.trim())
  .refine((value) => value.length >= min, { message: `${what} must be at least ${min} characters of real content.` })
  .refine((value) => value.length <= max, { message: `${what} must be at most ${max} characters.` })

const optionalText = (max: number) => z.string().transform((value) => value.trim().slice(0, max)).optional()

/**
 * A list the agent can give as newline-separated text (what a shell command or a `--file` field carries) or as a real array.
 * Blank lines are dropped, so trailing newlines never count as an entry.
 */
const list = (min: number, what: string, max = 40) => z.union([z.string(), z.array(z.string())])
  .transform((value) => (Array.isArray(value) ? value : value.split('\n'))
    .map((item) => item.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, max))
  .refine((value) => value.length >= min, {
    message: min === 1 ? `${what} needs at least one entry, one per line.`
      : `${what} needs at least ${min} entries, one per line — that is the point of the record.`,
  })

/** `text | source` becomes a statement with its source; without a source it is recorded as "source not stated". */
function statements(kind: StatementKind) {
  return list(0, 'This field').transform((items) => items.map((item): Statement => {
    const [text, ...rest] = item.split('|')
    return { text: (text ?? '').trim(), kind, source: rest.join('|').trim() || 'source not stated' }
  }).filter((item) => item.text.length > 0))
}

const payloads = {
  application_profile: z.object({
    component: trimmed(3, 160, 'component'),
    purpose: trimmed(20, 2000, 'purpose'),
    entryPoints: optionalText(2000),
    auth: optionalText(2000),
    roles: optionalText(2000),
    data: optionalText(2000),
    integrations: optionalText(2000),
    facts: statements('fact').default([]),
    inferences: statements('inference').default([]),
    unknowns: list(0, 'unknowns').default([]),
  }).refine((value) => value.facts.length + value.inferences.length + value.unknowns.length > 0, {
    message: 'A profile needs at least one --fact, --inference or --unknown. Mark every statement as one of the three; an unknown is a real answer.',
  }),

  observation: z.object({
    what: block(20, 4000, 'what'),
    where: trimmed(1, 500, 'where'),
    how: trimmed(10, 1000, 'how'),
    artifact: optionalText(500),
  }),

  anomaly: z.object({
    observationId: optionalText(80),
    what: block(20, 2000, 'what'),
    unexpected: trimmed(20, 2000, 'unexpected'),
    explanations: list(2, 'explanations'),
    relevance: trimmed(10, 1000, 'relevance'),
    confidence: z.enum(['low', 'medium', 'high']),
    status: z.enum(anomalyStatuses).default('new'),
    nextQuestion: trimmed(10, 500, 'next question'),
  }),

  opportunity: z.object({
    what: block(20, 1000, 'what'),
    whereSeen: trimmed(1, 500, 'where it was seen'),
    whyInteresting: trimmed(20, 1000, 'why it is interesting'),
    scopeNote: optionalText(1000),
  }),

  hypothesis: z.object({
    claim: trimmed(20, 1000, 'claim'),
    observations: list(1, 'supporting observations'),
    alternatives: list(1, 'alternative explanations'),
    assumptions: list(0, 'assumptions').default([]),
    expectedIfTrue: trimmed(10, 1000, 'expected result if the claim is true'),
    expectedIfAlternative: trimmed(10, 1000, 'expected result under the alternative'),
    test: block(20, 1500, 'the test that separates them'),
    evidenceNeeded: trimmed(10, 1000, 'evidence needed'),
    result: z.enum(hypothesisResults).default('open'),
  }),

  experiment: z.object({
    hypothesisId: z.string().transform((value) => value.trim())
      .refine((value) => isJournalId(value) && value.startsWith('hyp-'),
        { message: 'An experiment needs the id of the hypothesis it tests, for example hyp-1a2b3c4d. Record the hypothesis first.' }),
    action: block(20, 4000, 'the exact request or action'),
    proofLevel: z.coerce.number().int().refine((value): value is ProofLevel => (proofLevels as readonly number[]).includes(value),
      { message: 'Proof level must be 0, 1 or 2.' }),
    result: block(10, 4000, 'result'),
    artifact: optionalText(500),
    profileNotApplicable: optionalText(1000),
  }),

  checkpoint: z.object({
    purpose: z.enum(checkpointPurposes),
    leadId: optionalText(80),
    stage: optionalText(40),
    investigated: block(20, 4000, 'what was investigated'),
    verified: block(10, 4000, 'what was verified'),
    rejected: block(10, 4000, 'what was rejected'),
    unknown: block(10, 4000, 'what is still unknown'),
    reason: trimmed(20, 2000, 'the reason for this pivot or closure'),
    stopReason: z.enum(stopReasons),
  }),

  review: z.object({
    subject: trimmed(1, 80, 'the subject under review'),
    verdict: z.enum(reviewVerdicts),
    strongestAlternative: trimmed(20, 2000, 'the strongest alternative explanation'),
    evidence: block(20, 4000, 'evidence'),
    reviewerKind: z.enum(['agent', 'researcher']).default('agent'),
  }),

  // The honest middle: you investigated a candidate, could not confirm it, and could not name a control
  // that rules it out either. Recorded so the thread stays alive with a named next step, instead of going
  // quiet — which is the single most common place curiosity dies. A proof gap does not close anything.
  proof_gap: z.object({
    subject: optionalText(80),
    what: block(20, 2000, 'what'),
    tried: block(20, 4000, 'what you tried and what came back'),
    gap: trimmed(20, 2000, 'the specific thing you could not get'),
    wouldSettle: trimmed(10, 1000, 'what would settle it'),
    confidence: z.enum(['low', 'medium', 'high']).default('medium'),
  }),

  // What the project's own past fixes say about where to look. Kraflr checks the cited commits against the clone.
  history_review: z.object({
    commits: z.union([z.string(), z.array(z.string())])
      .transform((value) => (Array.isArray(value) ? value : [value]).flatMap((item) => item.split(/[\s,]+/)).filter(Boolean).slice(0, 40))
      .refine((value) => value.length > 0, { message: 'commits needs at least one commit hash you read.' }),
    lookedFor: block(20, 2000, 'what you looked for'),
    found: block(30, 4000, 'what the history showed, including where the same mistake may remain'),
    variantsChecked: optionalText(2000),
  }),
} satisfies Record<JournalType, z.ZodType>

export type JournalPayloads = { [K in JournalType]: z.output<(typeof payloads)[K]> }
export type JournalPayload = JournalPayloads[JournalType]

export interface JournalRecord<T extends JournalType = JournalType> {
  id: string
  panelId: string
  scopeVersion: number
  type: T
  version: number
  supersedes: string | null
  payload: JournalPayloads[T]
  agentId: string | null
  agentLabel: string
  model: string
  provider: string
  createdAt: string
}

/** The flags each type takes, used to build the help text and the refusal messages agents actually read. */
export const journalFields: Record<JournalType, { required: string[]; optional: string[] }> = {
  application_profile: { required: ['component', 'purpose'], optional: ['entry-points', 'auth', 'roles', 'data', 'integrations', 'fact', 'inference', 'unknown'] },
  observation: { required: ['what', 'where', 'how'], optional: ['artifact'] },
  anomaly: { required: ['what', 'unexpected', 'explanations', 'relevance', 'confidence', 'next-question'], optional: ['observation', 'status'] },
  opportunity: { required: ['what', 'where', 'why'], optional: ['scope-note'] },
  hypothesis: { required: ['claim', 'observations', 'alternatives', 'expected-if-true', 'expected-if-alternative', 'test', 'evidence-needed'], optional: ['assumptions', 'result'] },
  experiment: { required: ['hypothesis', 'action', 'proof-level', 'result'], optional: ['artifact', 'profile-not-applicable'] },
  checkpoint: { required: ['purpose', 'investigated', 'verified', 'rejected', 'unknown', 'reason', 'stop-reason'], optional: ['lead', 'stage'] },
  review: { required: ['subject', 'verdict', 'alternative', 'evidence'], optional: [] },
  proof_gap: { required: ['what', 'tried', 'gap', 'would-settle'], optional: ['subject', 'confidence'] },
  history_review: { required: ['commits', 'looked-for', 'found'], optional: ['variants-checked'] },
}

/** CLI flag names mapped to payload fields, so `--entry-points` and `--next-question` reach the right place. */
const flagAliases: Record<string, string> = {
  'entry-points': 'entryPoints', 'next-question': 'nextQuestion', 'proof-level': 'proofLevel',
  'stop-reason': 'stopReason', 'evidence-needed': 'evidenceNeeded', 'expected-if-true': 'expectedIfTrue',
  'expected-if-alternative': 'expectedIfAlternative', 'profile-not-applicable': 'profileNotApplicable',
  'scope-note': 'scopeNote', 'where-seen': 'whereSeen', 'why': 'whyInteresting', 'why-interesting': 'whyInteresting',
  'would-settle': 'wouldSettle', 'settles': 'wouldSettle', 'looked-for': 'lookedFor', 'variants-checked': 'variantsChecked',
  'alternative': 'strongestAlternative', 'hypothesis': 'hypothesisId', 'observation': 'observationId',
  'lead': 'leadId', 'fact': 'facts', 'inference': 'inferences', 'unknown': 'unknowns',
  'explanation': 'explanations', 'alternatives': 'alternatives', 'observations': 'observations',
}

/**
 * A few flag names mean different things in different records, and an agent should not have to remember which spelling
 * belongs to which type. These win over the shared aliases for the type named.
 */
const perType: Partial<Record<JournalType, Record<string, string>>> = {
  // Where an opportunity was noticed, not an observation's location.
  opportunity: { where: 'whereSeen' },
  // What is still unknown at this checkpoint, not the application profile's list of unknowns.
  checkpoint: { unknown: 'unknown' },
  // The claim under review, not an anomaly's competing explanations.
  review: { alternative: 'strongestAlternative', alternatives: 'strongestAlternative' },
}

/** Turns the flags an agent passed into the payload field names, before validation. */
export function journalInput(type: JournalType, flags: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {}
  for (const [flag, value] of Object.entries(flags)) {
    input[perType[type]?.[flag] ?? flagAliases[flag] ?? flag] = value
  }
  return input
}

export class JournalError extends Error {}

/**
 * Validates one record. Every refusal names the field and says what a good value looks like, because the agent reading it is
 * the one that has to fix the command, usually without being able to ask.
 */
export function parseJournal<T extends JournalType>(type: T, input: Record<string, unknown>): JournalPayloads[T] {
  if (!journalTypes.includes(type)) {
    throw new JournalError(`Unknown record type "${type}". Use one of: ${journalTypes.join(', ')}.`)
  }
  const result = payloads[type].safeParse(input)
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const field = issue.path.filter((part) => typeof part === 'string').join('.')
      const flag = field ? '--' + (Object.entries(flagAliases).find(([, name]) => name === field)?.[0] ?? field) : ''
      return (flag ? flag + ': ' : '') + issue.message
    })
    const { required } = journalFields[type]
    const name = journalLabels[type].toLowerCase()
    throw new JournalError([`${/^[aeiou]/.test(name) ? 'An' : 'A'} ${name} record was not saved.`, ...problems,
      `Required: ${required.map((name) => '--' + name).join(' ')}.`].join('\n'))
  }
  return result.data as JournalPayloads[T]
}

/**
 * A one-line summary of a record, for lists and for the compiled context pack. Every part is optional, because an older
 * record or an imported one may not carry a field this version expects: an absent part is left out with its separator
 * rather than printed as a dangling dash, so a summary never opens or closes on punctuation.
 */
export function journalSummary(record: Pick<JournalRecord, 'type' | 'payload'>): string {
  const payload = record.payload as Record<string, unknown>
  const text = (key: string) => typeof payload[key] === 'string' ? (payload[key] as string).trim() : ''
  /** Joins the parts that have something to say, with the separator only where it sits between two of them. */
  const join = (separator: string, ...parts: string[]) => parts.filter(Boolean).join(separator)
  /** A parenthetical, dropped entirely when nothing inside it is known. */
  const aside = (...parts: string[]) => { const inner = parts.filter(Boolean).join(', '); return inner ? ` (${inner})` : '' }
  switch (record.type) {
    case 'application_profile': return join(': ', text('component'), text('purpose'))
    case 'observation': return join(' — ', text('where'), text('what'))
    case 'anomaly': return text('what')
      + aside(text('confidence') && `confidence ${text('confidence')}`, text('status'))
    case 'opportunity': return text('what') + aside(text('whereSeen'))
    case 'hypothesis': return text('claim') + (text('result') ? ` [${text('result')}]` : '')
    case 'experiment': return join(' → ', text('action'), text('result'))
    case 'checkpoint': return join(': ', text('purpose'), text('reason'))
    case 'review': return join(' — ', text('subject'), text('verdict'))
    case 'proof_gap': return join(' — ', text('what'), text('gap') && `gap: ${text('gap')}`)
    case 'history_review': return join(' — ', text('lookedFor'), text('found'))
    default: return ''
  }
}

/** Words that carry no information about what a record is about, so two records are not called alike because both say "the". */
const noise = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'been', 'to', 'of', 'in', 'on',
  'at', 'for', 'with', 'that', 'this', 'it', 'its', 'as', 'by', 'from', 'not', 'no', 'does', 'do', 'did', 'has', 'have', 'had',
  'can', 'could', 'would', 'should', 'may', 'might', 'will', 'which', 'when', 'what', 'who', 'how', 'why', 'if', 'then'])

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g)?.filter((word) => !noise.has(word)) ?? [])

/**
 * How alike two pieces of text are, from 0 to 1, by the words they share. Deliberately crude: it only has to be good enough
 * to ask "have you seen this already?", and it is never used to refuse anything.
 */
export function textOverlap(left: string, right: string): number {
  const a = words(left), b = words(right)
  if (a.size < 3 || b.size < 3) return 0
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared / Math.min(a.size, b.size)
}

/** The threshold at which a new record is worth mentioning as possibly already recorded. */
export const duplicateAt = 0.72

/**
 * Claims the method does not allow without a written checkpoint behind them. A target is never "hardened" because a few
 * payloads failed, and no area is "exhausted" until the attempts, the rejected hypotheses and the remaining unknowns are written down.
 */
export const unprovenClaim = /\b(?:hardened|exhausted|not exploitable|fully (?:reviewed|audited|tested)|no vulnerabilities)\b/i
export function claimsCompleteness(...texts: (string | undefined)[]) {
  const match = texts.filter(Boolean).map((text) => unprovenClaim.exec(text!)).find(Boolean)
  return match?.[0]?.toLowerCase()
}
