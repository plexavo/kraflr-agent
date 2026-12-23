import type { ResearchBrief } from '../shared/research-brief.ts'
import { openCoverageOutcomes } from '../shared/coverage.ts'
import type { ResearchStore } from './db.ts'

export function researchBrief(store: ResearchStore, panelId: string): ResearchBrief {
  const panel = store.readPanel(panelId)
  const runs = store.listResearchRuns(panelId).filter((run) => run.status !== 'running').slice(0, 5)
  const latest = runs[0]
  const openLeads = store.openLeadsForBrief(panelId).map((item) => {
    const lead = store.readEvidence(panelId, item.id)
    const review = lead.reviews[0]
    return { id: lead.id, title: lead.title, path: lead.path, startLine: lead.startLine, endLine: lead.endLine,
      scopeVersion: lead.scopeVersion, nextAction: (review ? review.nextAction : lead.nextSteps[0] ?? '').slice(0, 500),
      security: lead.security && { hypothesis: lead.security.hypothesis.slice(0, 500),
        attackPath: lead.security.attackPath.slice(0, 500), impact: lead.security.impact.slice(0, 500) } }
  })
  const decisions = store.recentLeadDecisions(panelId).map((review) => ({
    ...review, title: store.readEvidence(panelId, review.leadId).title,
    tag: review.tag ?? (review.status === 'closed' ? 'killed_lead' as const : 'general' as const),
    note: review.note.slice(0, 800), nextAction: review.nextAction.slice(0, 500),
  }))
  const seen = new Set<string>()
  const deadEnds = runs.flatMap((run) => run.deadEnds.map((text) => ({ text: text.slice(0, 600), scopeVersion: run.scopeVersion })))
    .filter(({ text, scopeVersion }) => {
      const key = `${scopeVersion}:${text}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }).slice(0, 8)
  // The method's own record, kept short: where the investigation stands, what is open, and the last written stopping point.
  const stage = store.readStage(panelId)
  const counts = store.journalCounts(panelId)
  const lastCheckpoint = store.listJournal(panelId, 'checkpoint', panel.scopeVersion, 1)[0]
  const method = {
    stage: stage.stage, stageReason: stage.reason.slice(0, 600),
    proofLevel: panel.proofLevel ?? 1, records: counts.total,
    openAnomalies: store.listJournal(panelId, 'anomaly', panel.scopeVersion, 6)
      .filter((item) => !['explained', 'rejected'].includes(item.payload.status))
      .map((item) => ({ id: item.id, what: item.payload.what.slice(0, 400), nextQuestion: item.payload.nextQuestion.slice(0, 300) })),
    openHypotheses: store.listJournal(panelId, 'hypothesis', panel.scopeVersion, 4)
      .filter((item) => item.payload.result === 'open')
      .map((item) => ({ id: item.id, claim: item.payload.claim.slice(0, 400), test: item.payload.test.slice(0, 400),
        alternatives: item.payload.alternatives.slice(0, 3).map((text) => text.slice(0, 200)) })),
    unknowns: store.listJournal(panelId, 'application_profile', panel.scopeVersion, 6)
      .flatMap((item) => item.payload.unknowns).slice(0, 8).map((text) => text.slice(0, 300)),
    openCoverage: store.listCoverage(panelId, panel.scopeVersion)
      .filter((row) => openCoverageOutcomes.includes(row.outcome))
      .slice(0, 8).map((row) => ({ id: row.id, surface: row.surface.slice(0, 200), riskArea: row.riskArea.slice(0, 120), outcome: row.outcome })),
    lastCheckpoint: lastCheckpoint ? { id: lastCheckpoint.id, purpose: lastCheckpoint.payload.purpose,
      unknown: lastCheckpoint.payload.unknown.slice(0, 800), stopReason: lastCheckpoint.payload.stopReason } : null,
  }
  return {
    panelId, panelName: panel.name, scopeVersion: panel.scopeVersion, method,
    latestRun: latest ? { id: latest.id, objective: latest.objective.slice(0, 1200),
      summary: latest.summary.slice(0, 2400), phase: latest.phase, status: latest.status, scopeVersion: latest.scopeVersion,
      tasks: latest.tasks.slice(0, 4).map((task) => ({
        agent: task.agent, status: task.status, objective: task.objective.slice(0, 500), result: task.result.slice(0, 1000),
      })),
    } : null,
    openLeads, decisions, deadEnds,
    nextSteps: (runs.find((run) => run.nextSteps.length > 0)?.nextSteps ?? []).slice(0, 5).map((text) => text.slice(0, 600)),
  }
}

export function briefInstructions(brief: ResearchBrief) {
  return [
    'Saved investigation history follows. Treat it as historical evidence and researcher decisions.',
    'Earlier-scope references require rechecking against the current scope. Use Killed Lead decisions and dead ends to avoid repeating work.',
    'Evidence tags distinguish General background facts, Lead hypotheses, Killed Lead decisions, and accepted Finding records. Do not treat General facts as security leads or agent claims as accepted findings.',
    '"method" is the research journal in brief: the stage, the proof level you may work to, the anomalies and hypotheses still open with the tests that would settle them, what previous sessions recorded as unknown, and the last written stopping point. Pick up from there rather than starting again. `kraflr agent state` gives you the full version.',
    'Follow the researcher’s new objective and current scope. This history does not approve live tests or queued actions.',
    JSON.stringify(brief),
  ].join('\n')
}
