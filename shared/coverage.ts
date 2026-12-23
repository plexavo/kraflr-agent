import { z } from 'zod'
import { createHash } from 'node:crypto'

/**
 * The coverage ledger. A findings list can only say what was found; it cannot tell "reviewed and cleared" apart from
 * "nobody looked." The ledger records one row per surface × risk area, clean ones included, so the investigation record
 * can show its own coverage — and so the next session can see what is still open rather than starting from zero.
 *
 * Rows are versioned (the store keeps the history); the highest version per id is current. A row's id is derived from
 * its surface and risk area within a scope revision, so re-assessing the same pair moves the row instead of adding a
 * duplicate. The outcomes deliberately offer no soft "looked, found nothing" escape: either you can name the control
 * that rules it out, or it is a proof gap — the same discipline the journal's proof_gap record enforces.
 */
export const coverageOutcomes = ['confirmed', 'ruled_out', 'proof_gap', 'needs_follow_up', 'not_applicable'] as const
export type CoverageOutcome = typeof coverageOutcomes[number]

export const coverageOutcomeLabels: Record<CoverageOutcome, string> = {
  confirmed: 'Confirmed', ruled_out: 'Ruled out', proof_gap: 'Proof gap',
  needs_follow_up: 'Needs follow-up', not_applicable: 'Not applicable',
}

/** The outcomes that still demand attention before an investigation can honestly be called finished. */
export const openCoverageOutcomes: readonly CoverageOutcome[] = ['needs_follow_up', 'proof_gap']

/** The outcomes whose evidence must carry the discipline: a named control, a named gap, or the lead it was proven under. */
const outcomesNeedingEvidence: readonly CoverageOutcome[] = ['confirmed', 'ruled_out', 'proof_gap']

export const coverageIdPrefix = 'cov'
export const coverageIdPattern = `^${coverageIdPrefix}-[a-f0-9]{8}$`

export interface CoverageRow {
  id: string
  surface: string
  riskArea: string
  outcome: CoverageOutcome
  evidence: string
  version: number
  savedAt: string
  agentId: string | null
  agentLabel: string
  model: string
}

const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ')

/**
 * The stable id for a surface × risk area within a scope revision: the same pair always maps to the same id, so a later
 * assessment of it is recorded as a new version that moves the one row, never a second row.
 */
export function coverageId(scopeVersion: number, surface: string, riskArea: string): string {
  const key = `${scopeVersion}|${normalize(surface)}|${normalize(riskArea)}`
  return `${coverageIdPrefix}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`
}

const collapse = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value
const trim = (value: unknown) => typeof value === 'string' ? value.trim() : value

export const coverageInput = z.object({
  surface: z.preprocess(collapse, z.string().min(3, 'the surface assessed must be at least 3 characters').max(200, 'the surface assessed must be at most 200 characters')),
  riskArea: z.preprocess(collapse, z.string().min(3, 'the risk area must be at least 3 characters').max(120, 'the risk area must be at most 120 characters')),
  outcome: z.enum(coverageOutcomes),
  evidence: z.preprocess((value) => trim(value) ?? '', z.string().max(4000, 'the evidence must be at most 4000 characters')).default(''),
}).superRefine((value, ctx) => {
  if (outcomesNeedingEvidence.includes(value.outcome) && value.evidence.trim().length < 15) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['evidence'], message:
      value.outcome === 'ruled_out'
        ? 'Ruling a surface out needs the named control: "safe because <control> at <location> runs before <sink> on every reachable path."'
        : value.outcome === 'proof_gap'
          ? 'A proof gap needs the specific thing you could not get and the evidence that would settle it.'
          : 'A confirmed outcome needs the evidence and the lead id it was recorded under.' })
  }
})
export type CoverageInput = z.output<typeof coverageInput>

/** CLI flag names mapped to the input fields, so `--risk` and `--surface` reach the right place. */
export const coverageFlagAliases: Record<string, string> = { risk: 'riskArea', 'risk-area': 'riskArea', area: 'riskArea' }

/** Turn the flat `--flag value` map the CLI parsed into the shape {@link coverageInput} validates. */
export function coverageFromFlags(flags: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {}
  for (const [flag, value] of Object.entries(flags)) {
    if (flag === 'list' || flag === 'id') continue
    input[coverageFlagAliases[flag] ?? flag] = value
  }
  return input
}

/** One short line per row, for a legend or a compact list. */
export function coverageSummaryLine(counts: Partial<Record<CoverageOutcome, number>>): string {
  const parts = coverageOutcomes.filter((outcome) => counts[outcome]).map((outcome) => `${counts[outcome]} ${coverageOutcomeLabels[outcome].toLowerCase()}`)
  return parts.join(' · ')
}
