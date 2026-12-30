import { StoreError, type ResearchStore } from '../server/db.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'
import { buildContextPack, packDigest, packMarkdown, packSummary } from '../server/context-pack.ts'
import {
  isOwnerOnlyStage, isWorkingStage, isBackwardMove, stageLabels, stages, ownerOnlyStages,
} from '../shared/investigation.ts'
import type { Stage } from '../shared/investigation.ts'
import {
  claimsCompleteness, duplicateAt, JournalError, journalFields, journalInput, journalLabels, journalSummary, journalTypes,
  parseJournal, proofCeilingFrom, proofLevelLabels, textOverlap,
} from '../shared/journal.ts'
import type { JournalRecord, JournalType, ProofLevel } from '../shared/journal.ts'
import { coverageFromFlags, coverageInput, coverageOutcomeLabels, openCoverageOutcomes } from '../shared/coverage.ts'
import type { CoverageOutcome, CoverageRow } from '../shared/coverage.ts'
import { providerFor } from '../shared/model-events.ts'
import { agentClosureRequested, agentKilled, closureRejected, closureRequest } from '../shared/evidence.ts'
import { unreviewedFindings } from '../server/report.ts'

/**
 * A source review is built on code that is really there and on what its history shows. `history` asks for the history
 * review too: needed before a claim (a lead or an experiment), not before reading and noting.
 */
export function requireSourceReady(store: ResearchStore, agent: AgentTerminalInfo, history: boolean) {
  const panel = store.readPanel(agent.panelId), scope = panel.scopeHistory[0]
  if (panel.type !== 'source' || !scope || scope.repositoryMode !== 'known' || !scope.repository) return
  if (scope.sourceFolder && !panel.checkout) {
    throw new StoreError(409, `Get the source first: follow "Getting the source" (clone in pieces into ${scope.sourceFolder}), then run \`kraflr agent source register\`.`)
  }
  if (history && !store.listJournal(agent.panelId, 'history_review', agent.scopeVersion ?? panel.scopeVersion, 1).length) {
    throw new StoreError(409, 'Review the git history first: read the past security fixes, look for the same mistake elsewhere, then record it with `kraflr agent note history_review --commits "<hash>,<hash>" --looked-for "…" --found "…"`.')
  }
}

/** Who wrote a record, as it is stored on it. The model is the exact string the adapter reported, not a family name. */
function author(agent: AgentTerminalInfo) {
  return { agentId: agent.id, agentLabel: agent.label, model: agent.model ?? '',
    provider: providerFor(agent.model ?? '', agent.kind) }
}

const asText = (value: unknown) => typeof value === 'string' ? value : ''

/**
 * `kraflr agent coverage --surface "…" --risk "…" --outcome … [--evidence "…"]`: one row in the coverage ledger.
 * Re-assessing the same surface × risk moves its one row to a new version rather than adding a duplicate. The outcomes
 * that still need work (needs_follow_up, proof_gap) are what the compiled state and the report surface as open.
 */
export function recordCoverage(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>,
  redact: (text: string) => string = (text) => text): { recorded: true; id: string; outcome: CoverageOutcome; surface: string; hint: string } {
  const panel = store.readPanel(agent.panelId)
  const scopeVersion = agent.scopeVersion ?? panel.scopeVersion
  const raw = coverageFromFlags(params)
  for (const [key, value] of Object.entries(raw)) if (typeof value === 'string') raw[key] = redact(value)

  const parsed = coverageInput.safeParse(raw)
  if (!parsed.success) {
    const lines = parsed.error.issues.map((issue) => {
      const field = String(issue.path[0] ?? '')
      const flag = field === 'riskArea' ? '--risk' : field ? `--${field}` : ''
      return `${flag ? `${flag}: ` : ''}${issue.message}`
    })
    throw new StoreError(400, `A coverage row was not saved. Give \`kraflr agent coverage --surface "…" --risk "…" --outcome ${Object.keys(coverageOutcomeLabels).join('|')}\`:\n- ${lines.join('\n- ')}`)
  }

  requireSourceReady(store, agent, false)
  const row = store.recordCoverage(agent.panelId, scopeVersion, parsed.data, author(agent))
  const open = openCoverageOutcomes.includes(row.outcome)
  return { recorded: true, id: row.id, outcome: row.outcome, surface: row.surface,
    hint: open
      ? `Recorded as ${row.id} (${coverageOutcomeLabels[row.outcome]}). It stays on the ledger as open until it is resolved — the compiled state and the report both surface it, so the next session sees what is still to do.`
      : `Recorded as ${row.id} (${coverageOutcomeLabels[row.outcome]}). The ledger now shows this surface was reviewed, not merely unmentioned. Re-assess it any time by recording the same surface and risk again.` }
}

/** The coverage ledger for a scope revision, formatted for `kraflr agent coverage` with no write flags. */
export function readCoverage(store: ResearchStore, agent: AgentTerminalInfo, outcome?: CoverageOutcome):
  { rows: CoverageRow[]; counts: Record<CoverageOutcome, number>; open: number; note?: string } {
  const panel = store.readPanel(agent.panelId)
  const scopeVersion = agent.scopeVersion ?? panel.scopeVersion
  const rows = store.listCoverage(agent.panelId, scopeVersion, outcome)
  const counts = store.coverageCounts(agent.panelId, scopeVersion)
  const open = openCoverageOutcomes.reduce((total, kind) => total + counts[kind], 0)
  return { rows, counts, open,
    note: rows.length ? undefined : 'No coverage recorded for this scope yet. Record a surface × risk you have assessed with `kraflr agent coverage --surface "…" --risk "…" --outcome …`.' }
}

/**
 * `kraflr agent note <type>`: one typed record in the research journal.
 *
 * The bare `kraflr agent note "some progress"` form still means a progress note — the first word decides, so every
 * instruction written before typed records existed keeps working.
 */
export function recordJournal(store: ResearchStore, agent: AgentTerminalInfo, type: JournalType,
  params: Record<string, unknown>, redact: (text: string) => string = (text) => text):
  { recorded: true; id: string; type: JournalType; hint: string; similarTo?: string; note?: string } {
  const panel = store.readPanel(agent.panelId)
  const scopeVersion = agent.scopeVersion ?? panel.scopeVersion
  const flags: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    flags[key] = typeof value === 'string' ? redact(value) : value
  }
  const supersedes = asText(flags.id).trim() || null
  delete flags.id
  delete flags.type

  let payload
  try { payload = parseJournal(type, journalInput(type, flags)) }
  catch (error) { throw error instanceof JournalError ? new StoreError(400, error.message) : error }

  if (['observation', 'anomaly', 'hypothesis', 'experiment'].includes(type)) requireSourceReady(store, agent, type === 'experiment')

  // An experiment is a test of a named hypothesis, run at a proof level the researcher allowed, on an application somebody
  // has already described. Each of those is checked here rather than trusted to the instructions.
  if (type === 'experiment') {
    const experiment = payload as import('../shared/journal.ts').JournalPayloads['experiment']
    const hypothesis = store.readJournal(agent.panelId, experiment.hypothesisId)
    if (!hypothesis || hypothesis.type !== 'hypothesis') {
      throw new StoreError(400, `No hypothesis ${experiment.hypothesisId} in this panel. Record it first with \`kraflr agent note hypothesis --claim "…" --alternatives "…" --test "…"\`, then pass its id as --hypothesis.`)
    }
    const profiles = store.listJournal(agent.panelId, 'application_profile', scopeVersion, 1)
    if (!profiles.length && !experiment.profileNotApplicable) {
      throw new StoreError(409, 'Understand the application before testing it: record an application_profile for the component you are about to test, or say why one does not apply with --profile-not-applicable "reason".')
    }
    const ceiling = proofCeiling(store, agent.panelId)
    if (experiment.proofLevel > ceiling) {
      throw new StoreError(403, `This investigation is at ${proofLevelLabels[ceiling]}. A level ${experiment.proofLevel} test needs the researcher to raise the proof level first — tell them what you want to do and why the smaller test is not enough.`)
    }
  }

  // A review is only independent if somebody else wrote the thing being reviewed.
  if (type === 'review') {
    const review = payload as import('../shared/journal.ts').JournalPayloads['review']
    const authorOfSubject = whoRecorded(store, agent.panelId, review.subject)
    if (authorOfSubject && (authorOfSubject.agentId === agent.id ||
        (!authorOfSubject.agentId && authorOfSubject.agentLabel === agent.label))) {
      throw new StoreError(409, `You recorded ${review.subject} yourself, so your review of it is not independent. A second session — ideally on a different model — has to try to falsify it. Ask the researcher to start one.`)
    }
    ;(payload as { reviewerKind: 'agent' | 'researcher' }).reviewerKind = 'agent'
  }

  // Said before the record is saved, never instead of saving it. An agent that genuinely wants two similar records can have
  // them; one that has lost track of what it already wrote is told so, with the id to revise.
  const alike = supersedes ? undefined : similarRecord(store, agent.panelId, scopeVersion, type, payload)
  const record = store.addJournal({ panelId: agent.panelId, scopeVersion, type, payload, supersedes, ...author(agent) })
  return { recorded: true, id: record.id, type, hint: nextStepHint(type, record),
    ...(alike ? { similarTo: alike.id, note: `This reads very like ${alike.id}, recorded by ${alike.agentLabel}: "${journalSummary(alike).slice(0, 160)}". It has been saved anyway. If you meant to revise that record rather than add another, run the same command again with --id ${alike.id}.` } : {}) }
}

/** An existing current record of the same type that says much the same thing, if there is one. */
function similarRecord(store: ResearchStore, panelId: string, scopeVersion: number, type: JournalType, payload: object) {
  const text = journalSummary({ type, payload } as Pick<JournalRecord, 'type' | 'payload'>)
  if (!text.trim()) return
  return store.listJournal(panelId, type, scopeVersion, 25)
    .find((item) => textOverlap(text, journalSummary(item)) >= duplicateAt)
}

/** What to do with the record just saved, so the agent is never left guessing which command follows. */
function nextStepHint(type: JournalType, record: JournalRecord): string {
  switch (type) {
    case 'application_profile': return `Saved as ${record.id}. Keep adding components as you learn them; mark anything you have not verified as an --inference, and anything you do not know as an --unknown.`
    case 'observation': return `Saved as ${record.id}. An observation is not a vulnerability. If it was unexpected, record an anomaly next and ask why it exists.`
    case 'anomaly': return `Saved as ${record.id}. When you can state a claim that could be wrong, record a hypothesis with its alternatives and the test that separates them.`
    case 'opportunity': return `Saved as ${record.id}. This does not change what you are working on. Carry on with the current question; the researcher decides whether it becomes its own investigation.`
    case 'hypothesis': return `Saved as ${record.id}. Now run the smallest safe test that separates it from its alternatives, and record the result with \`kraflr agent note experiment --hypothesis ${record.id}\`.`
    case 'experiment': return `Saved as ${record.id}. If it supports the claim, record the lead (or confirm it with proof and a control case). If it rules it out, say so by revising the hypothesis with --id and --result rejected.`
    case 'checkpoint': return `Saved as ${record.id}. The researcher can see it. A pivot or a closure that needed this checkpoint can now be requested.`
    case 'history_review': return `Saved as ${record.id}. Leads and experiments are open now. Keep checking new areas you fetch against the same past mistakes.`
    case 'review': return `Saved as ${record.id}. Your verdict is attached to the record you reviewed.`
    case 'proof_gap': return `Saved as ${record.id}. This closes nothing: the lead stays open with the gap on its record, so the next session picks up a live thread with a named next step instead of a silence. If later work gets the missing piece, confirm or rule it out then.`
    default: return `Saved as ${record.id}.`
  }
}

/** Who recorded a journal record or a lead, so a review can be checked for independence. */
function whoRecorded(store: ResearchStore, panelId: string, subject: string): { agentId: string | null; agentLabel: string } | undefined {
  const record = store.readJournal(panelId, subject)
  if (record) return { agentId: record.agentId, agentLabel: record.agentLabel }
  try {
    const lead = store.readEvidence(panelId, subject)
    // A lead an agent recorded carries the run it came from; that run names the session.
    try { const run = store.readResearchRun(panelId, lead.runId); return { agentId: run.parentId, agentLabel: run.parentName } }
    catch { return { agentId: null, agentLabel: lead.agent } }
  } catch { return undefined }
}

/**
 * The proof level work in this panel may reach, read from the panel. The rule itself is `proofCeilingFrom` in
 * `shared/journal.ts`, because the research prompt has to describe the same ceiling this gate enforces.
 */
export function proofCeiling(store: ResearchStore, panelId: string): ProofLevel {
  const panel = store.readPanel(panelId)
  return proofCeilingFrom(panel.scopeHistory[0]?.accessMode, panel.proofLevel)
}

/** `kraflr agent state`: where the investigation stands, compiled from the records. */
export function agentState(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>) {
  const task = asText(params.task)
  const pack = buildContextPack(store, agent.panelId, task, agent.parent ? 'full' : 'child')
  const digest = packDigest(pack)
  if (params.full === true || asText(params.format) === 'markdown') {
    return { digest, markdown: packMarkdown(pack) }
  }
  return { digest, ...packSummary(pack) }
}

/** `kraflr agent resume`: the compiled handoff, as markdown, for this or any other model. */
export function agentResume(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>) {
  const pack = buildContextPack(store, agent.panelId, asText(params.task), 'full')
  return { digest: packDigest(pack), markdown: packMarkdown(pack) }
}

/**
 * `kraflr agent stage <NAME> --reason "…"`. An agent moves between working stages itself; the endings belong to the
 * researcher and need a checkpoint behind them, so an investigation is never quietly declared finished.
 */
export function requestStage(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>) {
  const requested = asText(params.stage).trim().toUpperCase().replace(/[\s-]+/g, '_') as Stage
  const reason = asText(params.reason).trim()
  if (!requested) throw new StoreError(400, `Name the stage: kraflr agent stage <${stages.join('|')}> --reason "…".`)
  if (!stages.includes(requested)) {
    throw new StoreError(400, `"${requested}" is not a stage. Use one of: ${stages.join(', ')}.`)
  }
  if (!reason) throw new StoreError(400, 'Every stage change needs --reason "…". Moving back is expected; the reason is what makes the record readable later.')
  const current = store.readStage(agent.panelId)
  if (isOwnerOnlyStage(requested)) {
    const checkpoint = latestCheckpoint(store, agent.panelId, 'stage')
    if (!checkpoint) {
      throw new StoreError(409, `Only the researcher can set ${stageLabels[requested]}, and only with a checkpoint behind it. Submit one first:\n  kraflr agent checkpoint --purpose stage --stage ${requested} --investigated "…" --verified "…" --rejected "…" --unknown "…" --reason "…" --stop-reason hypothesis_exhausted\nThen tell the researcher it is waiting for them.`)
    }
    return { requested: requested, stage: current.stage, awaitingResearcher: true, checkpoint: checkpoint.id,
      hint: `Checkpoint ${checkpoint.id} is recorded and the researcher can see the request. ${stageLabels[requested]} is theirs to set; carry on or stop as you judged, but do not record this investigation as finished yourself.` }
  }
  if (!isWorkingStage(requested) && requested !== 'PAUSED' && requested !== 'BLOCKED') {
    throw new StoreError(409, `${stageLabels[requested]} is set by the researcher.`)
  }
  // Report drafting is where a claim becomes something somebody acts on. Nothing reaches it that only its own author has read.
  if (requested === 'REPORT') {
    const unchecked = unreviewedFindings(store, agent.panelId)
    if (unchecked.length) {
      throw new StoreError(409, [
        `${unchecked.length} Finding${unchecked.length > 1 ? 's have' : ' has'} only been examined by the session that claimed ${unchecked.length > 1 ? 'them' : 'it'}:`,
        ...unchecked.slice(0, 8).map((lead) => `  ${lead.id} — ${lead.title}`),
        'A second session has to try to falsify each one before this investigation moves to report drafting. Ask the researcher to start one, and tell them which findings need it.',
        'If you are that second session, record your verdict with `kraflr agent note review --subject <lead-id> --verdict upheld|not_upheld|unclear --alternative "the strongest case against it" --evidence "what you checked"`.',
      ].join('\n'))
    }
  }
  const backward = isBackwardMove(current.stage, requested)
  const record = store.moveStage(agent.panelId, requested, reason, author(agent))
  return { stage: record.stage, from: current.stage, backward, version: record.version,
    hint: backward ? 'Moved back a stage with your reason, which is exactly how this is meant to be used when the evidence does not hold.' : `Stage is now ${stageLabels[record.stage]}.` }
}

/** `kraflr agent checkpoint`: the written account a pivot or a closure needs behind it. */
export function recordCheckpoint(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>,
  redact: (text: string) => string = (text) => text) {
  const result = recordJournal(store, agent, 'checkpoint', { ...params, purpose: asText(params.purpose) || 'pause' }, redact)
  const purpose = asText(params.purpose) || 'pause'
  const lead = asText(params.lead).trim()
  return { ...result, hint: purpose === 'closure' && lead
    ? `Checkpoint ${result.id} saved. You can now request closure of ${lead} with \`kraflr agent kill ${lead} --tested "…" --reason "…"\`; the researcher makes the final call.`
    : purpose === 'pivot' ? `Checkpoint ${result.id} saved, so the thread is readable by whoever picks this up. Say in your reply what you are moving to and why.`
    : result.hint }
}

/**
 * The researcher's decision on a closure an agent asked for. Approving writes the kill the agent could not write itself,
 * keeping its account of what it tried; rejecting returns the lead to ordinary open work with what to do next.
 */
export function decideClosure(store: ResearchStore, panelId: string, leadId: string, decision: 'approve' | 'reject', note = '') {
  const lead = store.readEvidence(panelId, leadId)
  const pending = closureRequest(lead, lead.reviews)
  if (!pending) throw new StoreError(409, 'No closure request is waiting on this lead.')
  const own = note.trim(), account = pending.note.slice(agentClosureRequested.length)
  const expectedVersion = lead.reviews[0]?.version ?? 0
  return decision === 'approve'
    ? store.saveLeadReview(panelId, leadId, { expectedVersion, status: 'closed', tag: 'killed_lead',
        note: `${agentKilled}${account}\nApproved by the researcher.${own ? ' ' + own : ''}`, nextAction: '' })
    : store.saveLeadReview(panelId, leadId, { expectedVersion, status: 'open', tag: 'lead',
        note: `${closureRejected}.${own ? ' ' + own : ''}\nThe agent reported: ${account.slice(0, 900)}`,
        nextAction: own || 'Keep working this lead; the reason given was not enough to close it.' })
}

/** The newest checkpoint of a purpose in the current scope, which is what a gate looks for. */
export function latestCheckpoint(store: ResearchStore, panelId: string, purpose: 'pivot' | 'closure' | 'pause' | 'stage',
  leadId?: string) {
  const panel = store.readPanel(panelId)
  return store.listJournal(panelId, 'checkpoint', panel.scopeVersion, 50)
    .find((record) => record.payload.purpose === purpose && (!leadId || record.payload.leadId === leadId))
}

/**
 * "Hardened", "exhausted", "no vulnerabilities" — claims about an area being finished. The method does not allow one
 * without the written account behind it: the attempts, the hypotheses that were ruled out, and what is still unknown.
 * A checkpoint anywhere in the current scope satisfies it; this asks for the thinking to exist, not for one per sentence.
 */
export function requireCheckpointForClaim(store: ResearchStore, agent: AgentTerminalInfo, ...texts: (string | undefined)[]) {
  const claim = claimsCompleteness(...texts)
  if (!claim) return
  const panel = store.readPanel(agent.panelId)
  const any = store.listJournal(agent.panelId, 'checkpoint', panel.scopeVersion, 1)
  if (any.length) return
  throw new StoreError(409, [
    `"${claim}" is a claim that an area is finished, and nothing in this investigation records the work behind it.`,
    'Write the checkpoint first, then say it:',
    '  kraflr agent checkpoint --purpose pause --investigated "what you looked at" --verified "what you established" \\',
    '    --rejected "which hypotheses you ruled out, and on what evidence" --unknown "what you still do not know" \\',
    '    --reason "why you are calling this done" --stop-reason hypothesis_exhausted',
    'A few payloads failing is not evidence that a target is hardened. If you cannot fill in "rejected" and "unknown", you are not finished — say what you actually did instead.',
  ].join('\n'))
}

/** The help an agent sees when it calls `note` with no usable type. */
export function journalHelp() {
  return ['`kraflr agent note <type>` records one research step. Types:',
    ...journalTypes.map((type) => {
      const { required, optional } = journalFields[type]
      return `  ${type} — ${journalLabels[type]}. Required: ${required.map((name) => '--' + name).join(' ')}${optional.length ? `. Optional: ${optional.map((name) => '--' + name).join(' ')}` : ''}`
    }),
    'Add `--id <record-id>` to revise a record you already saved; the old version is kept.',
    'For text with quotes, apostrophes or semicolons, write the fields as a flat JSON object in your session folder and pass `--file that-file.json` instead.',
    '`kraflr agent note "plain progress text"` with no type is still a progress note for the researcher.',
    `Stages: kraflr agent stage <${stages.join('|')}> --reason "…" (${ownerOnlyStages.join(', ')} are the researcher's).`,
  ].join('\n')
}
