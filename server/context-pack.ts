import { createHash } from 'node:crypto'
import { isWorkingStage, stageLabels } from '../shared/investigation.ts'
import type { Stage } from '../shared/investigation.ts'
import { journalLabels, proofLevelLabels } from '../shared/journal.ts'
import type { JournalRecord, ProofLevel, Statement } from '../shared/journal.ts'
import { accessLabels, researchLabels } from '../shared/research.ts'
import { coverageOutcomeLabels, openCoverageOutcomes } from '../shared/coverage.ts'
import type { ResearchStore } from './db.ts'

/**
 * The compiled context pack: what an agent needs to carry on this investigation, built from the records rather than from a
 * conversation. The same records and the same task always produce the same pack, so two sessions can be compared.
 *
 * Freshness is carried as the timestamp a thing was recorded, never as "three days ago": an age depends on when you ask, and
 * a pack that changes every minute cannot be compared with itself. The renderer turns timestamps into ages at display time.
 *
 * Nothing here is merged. Where two records disagree, both are listed and the disagreement is named.
 */
export interface PackItem {
  text: string
  /** Who recorded it and on what, for example "Claude Code · claude-opus-5". */
  source: string
  /** When it was recorded (ISO), or an empty string for something derived from the scope itself. */
  at: string
  /** The record it came from, so the agent can read the whole thing. */
  id?: string
}

export interface PackHypothesis {
  id: string
  claim: string
  alternatives: string[]
  test: string
  expectedIfTrue: string
  expectedIfAlternative: string
  evidenceNeeded: string
  result: string
  source: string
  at: string
}

export interface ContextPack {
  panelId: string
  panelName: string
  researchType: string
  scopeVersion: number
  stage: Stage
  stageLabel: string
  stageReason: string
  proofLevel: ProofLevel
  /** The task this pack was compiled for. Part of the identity of the pack. */
  task: string
  slice: 'full' | 'child'
  scope: PackItem[]
  profile: PackItem[]
  openAnomalies: PackItem[]
  hypotheses: PackHypothesis[]
  experiments: PackItem[]
  openLeads: PackItem[]
  /** Coverage rows still open (needs follow-up or an unresolved proof gap), so a later session sees what is left. */
  openCoverage: PackItem[]
  lastCheckpoint: PackItem | null
  unknowns: PackItem[]
  /** Records that disagree with each other. Listed, never resolved. */
  conflicts: string[]
  nextAction: string
  /** Sections that were cut to stay inside the budget, and how to read the rest. */
  truncated: string[]
}

/** Per-section limits. A pack is meant to be read in full by a model that then does the work, not to be the work. */
const limits = {
  scope: 14, profile: 12, anomalies: 8, hypotheses: 4, experiments: 8, leads: 8, unknowns: 10, coverage: 12,
  /** Characters per item, before the whole pack is checked against `totalBudget`. */
  item: 600,
  /** The whole pack, as rendered markdown. Roughly 6k tokens, which leaves a working session most of its context. */
  totalBudget: 24_000,
}

const clip = (text: string, max = limits.item) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + '…' : flat
}
const sourceOf = (record: Pick<JournalRecord, 'agentLabel' | 'model'>) =>
  [record.agentLabel || 'unattributed', record.model].filter(Boolean).join(' · ')

function statementItems(record: JournalRecord<'application_profile'>): PackItem[] {
  const payload = record.payload
  const all: Statement[] = [...payload.facts, ...payload.inferences]
  return [
    { text: `${payload.component}: ${clip(payload.purpose)}`, source: sourceOf(record), at: record.createdAt, id: record.id },
    ...all.map((statement) => ({
      text: `${payload.component} — [${statement.kind}] ${clip(statement.text, 300)} (source: ${clip(statement.source, 120)})`,
      source: sourceOf(record), at: record.createdAt, id: record.id,
    })),
  ]
}

/**
 * Where records disagree. Only disagreements Kraflr can see for certain are named: two current profiles of the same
 * component, and a hypothesis or Finding that an independent review did not uphold.
 */
function findConflicts(profiles: JournalRecord<'application_profile'>[], hypotheses: JournalRecord<'hypothesis'>[],
  reviews: JournalRecord<'review'>[]): string[] {
  const conflicts: string[] = []
  const byComponent = new Map<string, JournalRecord<'application_profile'>[]>()
  for (const profile of profiles) {
    const key = profile.payload.component.toLowerCase().trim()
    byComponent.set(key, [...(byComponent.get(key) ?? []), profile])
  }
  for (const [, group] of byComponent) {
    if (group.length < 2) continue
    conflicts.push(`Two current profiles describe "${group[0]!.payload.component}": ${group.map((item) => `${item.id} (${sourceOf(item)})`).join(' and ')}. Read both; do not assume the newer one is right.`)
  }
  for (const hypothesis of hypotheses) {
    const against = reviews.filter((review) => review.payload.subject === hypothesis.id && review.payload.verdict === 'not_upheld')
    if (against.length && hypothesis.payload.result === 'supported') {
      conflicts.push(`Hypothesis ${hypothesis.id} is recorded as supported, but review ${against[0]!.id} did not uphold it: ${clip(against[0]!.payload.strongestAlternative, 240)}`)
    }
  }
  return conflicts
}

/**
 * Builds the pack. Deterministic: it reads records and the task, and nothing else. No clock, no live session list, no
 * ordering that depends on anything but the records themselves.
 */
export function buildContextPack(store: ResearchStore, panelId: string, task = '', slice: 'full' | 'child' = 'full'): ContextPack {
  const panel = store.readPanel(panelId)
  const scope = panel.scopeHistory[0]
  const stage = store.readStage(panelId)
  const web = panel.type === 'web'
  const scopeItems: PackItem[] = []
  const add = (label: string, value: string | undefined) => {
    if (value && value.trim()) scopeItems.push({ text: `${label}: ${clip(value, 400)}`, source: `scope revision ${panel.scopeVersion}`, at: scope?.savedAt ?? '' })
  }
  add('Target', scope?.targetName)
  if (web) {
    add('Authorized targets', scope?.webTargets.split(/[\n,;]+/).map((item) => item.trim()).filter(Boolean).join(', '))
    add('Rules of engagement', scope?.roeReference || scope?.notes)
    add('Allowed actions', scope ? (scope.accessMode === 'read_write' ? 'State-changing tests allowed where the rules allow them' : 'Read-only testing (GET, HEAD, OPTIONS)') : undefined)
  } else {
    add('Source', scope?.repository)
    add('Revision', scope?.resolvedCommit || scope?.revision)
    add('Prepared checkout', scope?.checkoutPath)
    add('Allowed actions', scope ? accessLabels[scope.accessMode] : undefined)
  }
  add('Restrictions', scope?.restrictions)

  const profiles = store.listJournal(panelId, 'application_profile', panel.scopeVersion, limits.profile)
  const anomalies = store.listJournal(panelId, 'anomaly', panel.scopeVersion, 40)
  const hypotheses = store.listJournal(panelId, 'hypothesis', panel.scopeVersion, 40)
  const experiments = store.listJournal(panelId, 'experiment', panel.scopeVersion, limits.experiments)
  const checkpoints = store.listJournal(panelId, 'checkpoint', panel.scopeVersion, 1)
  const reviews = store.listJournal(panelId, 'review', panel.scopeVersion, 40)

  const openAnomalies = anomalies.filter((item) => !['explained', 'rejected'].includes(item.payload.status))
  const openHypotheses = hypotheses.filter((item) => item.payload.result === 'open' || item.payload.result === 'supported')
  const leads = store.openLeadsForBrief(panelId)
  const openCoverage = store.listCoverage(panelId, panel.scopeVersion).filter((row) => openCoverageOutcomes.includes(row.outcome))

  const truncated: string[] = []
  const take = <T>(items: T[], max: number, what: string, how: string) => {
    if (items.length > max) truncated.push(`${items.length - max} more ${what} — ${how}`)
    return items.slice(0, max)
  }

  const unknowns: PackItem[] = profiles.flatMap((profile) => profile.payload.unknowns.map((text) => ({
    text: `${profile.payload.component}: ${clip(text, 300)}`, source: sourceOf(profile), at: profile.createdAt, id: profile.id,
  })))
  const lastCheckpoint = checkpoints[0]
    ? { text: `${checkpoints[0].payload.purpose}: ${clip(checkpoints[0].payload.reason, 400)} | still unknown: ${clip(checkpoints[0].payload.unknown, 400)}`,
      source: sourceOf(checkpoints[0]), at: checkpoints[0].createdAt, id: checkpoints[0].id }
    : null

  // What to do next, in the order the method wants it: finish the profile, explain an anomaly, test a hypothesis, then report.
  const nextAction = !scope ? 'Ask the researcher to save an authorized scope. Nothing is tested before that.'
    : !web && scope.sourceFolder && !panel.checkout ? 'Get the source: clone in pieces as "Getting the source" says, then run `kraflr agent source register`.'
    : !profiles.length ? 'Record the application profile first (`kraflr agent note application_profile`). Understand the application before testing it.'
    : !web && scope.repositoryMode === 'known' && scope.repository && !store.listJournal(panelId, 'history_review', panel.scopeVersion, 1).length
      ? 'Review the git history: read past security fixes, look for the same mistake elsewhere, then record `kraflr agent note history_review`. Leads and experiments wait for it.'
    : openHypotheses.length ? `Run the test that separates hypothesis ${openHypotheses[0]!.id} from its alternatives, then record the experiment.`
    : openAnomalies.length ? `Turn anomaly ${openAnomalies[0]!.id} into a hypothesis with alternatives and a test, or explain it.`
    : leads.length ? `Verify open lead ${leads[0]!.id}, then confirm or kill it.`
    : openCoverage.length ? `Resolve open coverage ${openCoverage[0]!.id} (${coverageOutcomeLabels[openCoverage[0]!.outcome]}): ${clip(openCoverage[0]!.surface, 120)} · ${clip(openCoverage[0]!.riskArea, 80)}.`
    : 'Observe the application and record what it actually does.'

  const pack: ContextPack = {
    panelId, panelName: panel.name, researchType: researchLabels[panel.type], scopeVersion: panel.scopeVersion,
    stage: stage.stage, stageLabel: stageLabels[stage.stage], stageReason: stage.reason,
    proofLevel: (panel.proofLevel ?? 1) as ProofLevel, task: clip(task, 500), slice,
    scope: take(scopeItems, limits.scope, 'scope fields', 'read the Scope tab'),
    profile: take(profiles.flatMap(statementItems), limits.profile, 'profile statements', 'run `kraflr agent state --full`'),
    openAnomalies: take(openAnomalies.map((item) => ({
      text: `${item.id} [${item.payload.status}, confidence ${item.payload.confidence}] ${clip(item.payload.what, 300)} — next question: ${clip(item.payload.nextQuestion, 200)}`,
      source: sourceOf(item), at: item.createdAt, id: item.id })), limits.anomalies, 'open anomalies', 'run `kraflr agent state --full`'),
    hypotheses: take(openHypotheses, limits.hypotheses, 'open hypotheses', 'run `kraflr agent state --full`').map((item) => ({
      id: item.id, claim: clip(item.payload.claim, 400), alternatives: item.payload.alternatives.map((text) => clip(text, 240)),
      test: clip(item.payload.test, 400), expectedIfTrue: clip(item.payload.expectedIfTrue, 240),
      expectedIfAlternative: clip(item.payload.expectedIfAlternative, 240), evidenceNeeded: clip(item.payload.evidenceNeeded, 240),
      result: item.payload.result, source: sourceOf(item), at: item.createdAt })),
    experiments: experiments.map((item) => ({
      text: `${item.id} (hypothesis ${item.payload.hypothesisId}, proof level ${item.payload.proofLevel}): ${clip(item.payload.action, 260)} → ${clip(item.payload.result, 260)}`,
      source: sourceOf(item), at: item.createdAt, id: item.id })),
    openLeads: take(leads.map((lead) => ({
      text: `${lead.id} ${clip(lead.title, 200)} (${lead.path})`, source: 'lead record', at: lead.createdAt, id: lead.id,
    })), limits.leads, 'open leads', 'open the Findings tab'),
    openCoverage: take(openCoverage.map((row) => ({
      text: `${row.id} [${coverageOutcomeLabels[row.outcome]}] ${clip(row.surface, 200)} · ${clip(row.riskArea, 120)}${row.evidence ? ` — ${clip(row.evidence, 240)}` : ''}`,
      source: 'coverage ledger', at: row.savedAt, id: row.id })), limits.coverage, 'open coverage rows', 'run `kraflr agent coverage`'),
    lastCheckpoint,
    unknowns: take(unknowns, limits.unknowns, 'recorded unknowns', 'run `kraflr agent state --full`'),
    conflicts: findConflicts(profiles, hypotheses, reviews),
    nextAction, truncated,
  }

  // A Child is given the question it has to answer, not the whole investigation: the scope, the stage, what is known about
  // the application and the current question. Other sessions' hypotheses and the closure history are not its business.
  if (slice === 'child') {
    return { ...pack, experiments: [], lastCheckpoint: null, openLeads: [],
      hypotheses: pack.hypotheses.slice(0, 1),
      truncated: [...pack.truncated, 'This is a Child slice: the Parent holds the full record. Ask it with `kraflr agent ask` if you need more.'] }
  }
  return pack
}

/**
 * A stable digest of a pack. The same records and task give the same digest on any machine, so two runs can be compared or a
 * repeat can be recognised. Only the compiled content counts — never a clock or a session id.
 */
export function packDigest(pack: ContextPack): string {
  const canonical = JSON.stringify(pack, Object.keys(pack).sort())
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

const ageOf = (at: string, now: number) => {
  if (!at) return ''
  const days = Math.floor((now - Date.parse(at)) / 86_400_000)
  return Number.isFinite(days) ? (days <= 0 ? 'today' : days === 1 ? '1 day old' : `${days} days old`) : ''
}

/**
 * The pack as markdown: what an agent reads at the start of a turn, and what the researcher pastes into any other model.
 * Freshness is computed here, against the clock, so the pack itself stays comparable.
 */
export function packMarkdown(pack: ContextPack, now = Date.now()): string {
  const item = (entry: PackItem) => {
    const age = ageOf(entry.at, now)
    return `- ${entry.text}  _(${[entry.source, age].filter(Boolean).join(', ')})_`
  }
  const section = (title: string, lines: string[]) => lines.length ? ['', `## ${title}`, '', ...lines] : []
  const lines = [
    `# Kraflr investigation state — ${pack.panelName}`, '',
    `${pack.researchType} · scope revision ${pack.scopeVersion} · stage **${pack.stageLabel}** · ${proofLevelLabels[pack.proofLevel]}`,
    '', `Stage reason: ${pack.stageReason}`,
    ...(pack.task ? ['', `Task this was compiled for: ${pack.task}`] : []),
    '', `**Next action.** ${pack.nextAction}`,
    ...section('Authorization', pack.scope.map(item)),
    ...section('What the application is', pack.profile.map(item)),
    ...section('Open anomalies (an observation is not a vulnerability)', pack.openAnomalies.map(item)),
    ...(pack.hypotheses.length ? ['', '## Current hypotheses', '', ...pack.hypotheses.flatMap((hypothesis) => [
      `### ${hypothesis.id} — ${hypothesis.claim} [${hypothesis.result}]`, '',
      `- Alternatives that would also explain it: ${hypothesis.alternatives.join(' | ')}`,
      `- Test that separates them: ${hypothesis.test}`,
      `- Expected if the claim is true: ${hypothesis.expectedIfTrue}`,
      `- Expected under the alternative: ${hypothesis.expectedIfAlternative}`,
      `- Evidence needed: ${hypothesis.evidenceNeeded}`,
      `- Recorded by ${hypothesis.source}${ageOf(hypothesis.at, now) ? ', ' + ageOf(hypothesis.at, now) : ''}`,
    ])] : []),
    ...section('Experiments already run', pack.experiments.map(item)),
    ...section('Open leads', pack.openLeads.map(item)),
    ...section('Coverage still open — resolve or carry forward, do not drop', pack.openCoverage.map(item)),
    ...section('Last checkpoint', pack.lastCheckpoint ? [item(pack.lastCheckpoint)] : []),
    ...section('Still unknown', pack.unknowns.map(item)),
    ...section('Conflicting records — read both, do not merge', pack.conflicts.map((text) => `- ${text}`)),
    ...section('Not shown here', pack.truncated.map((text) => `- ${text}`)),
    '',
  ]
  const text = lines.join('\n')
  if (text.length <= limits.totalBudget) return text
  return text.slice(0, limits.totalBudget) + `\n\n_(Pack truncated at ${limits.totalBudget} characters. Read the rest with \`kraflr agent state --full\`.)_\n`
}

/** The short form `kraflr agent state` prints: enough to act, small enough to read every turn. */
export function packSummary(pack: ContextPack) {
  return {
    panel: pack.panelName, scopeVersion: pack.scopeVersion, stage: pack.stage, stageLabel: pack.stageLabel,
    proofLevel: pack.proofLevel, proofLevelMeaning: proofLevelLabels[pack.proofLevel],
    openAnomalies: pack.openAnomalies.map((entry) => entry.text),
    openHypotheses: pack.hypotheses.map((entry) => ({ id: entry.id, claim: entry.claim, test: entry.test, alternatives: entry.alternatives })),
    openLeads: pack.openLeads.map((entry) => entry.text),
    openCoverage: pack.openCoverage.map((entry) => entry.text),
    lastCheckpoint: pack.lastCheckpoint?.text ?? null,
    unknowns: pack.unknowns.map((entry) => entry.text),
    conflicts: pack.conflicts,
    nextAction: pack.nextAction,
    recordTypes: Object.entries(journalLabels).map(([type, label]) => `${type} (${label})`),
  }
}

/** How long an investigation can sit in a working stage before it is worth asking what happened to it. */
export const staleAfterDays = 10

/**
 * An investigation left in the middle. Not a failure and not a nag: one that stopped at a working stage with nothing written
 * since is either finished and unlabelled, or dropped, and either way the researcher is the one who knows which.
 */
export function staleInvestigation(store: ResearchStore, panelId: string, now = Date.now()) {
  const stage = store.readStage(panelId)
  if (!isWorkingStage(stage.stage)) return
  const panel = store.readPanel(panelId)
  const latest = store.journalPage(panelId, 0).records[0]?.createdAt ?? stage.movedAt ?? panel.updatedAt
  const days = Math.floor((now - Date.parse(latest)) / 86_400_000)
  if (!Number.isFinite(days) || days < staleAfterDays) return
  const unknowns = store.listJournal(panelId, 'checkpoint', panel.scopeVersion, 1)[0]?.payload.unknown
  return { days, stage: stage.stage,
    text: `Nothing has been recorded here for ${days} days, and it is still at ${stageLabels[stage.stage]}.`
      + (unknowns ? ` The last checkpoint left this open: ${unknowns.slice(0, 200)}` : ' There is no checkpoint saying where it stopped.')
      + ' Pick it up, or mark it Paused, Inconclusive or Completed so the record says what happened to it.' }
}
