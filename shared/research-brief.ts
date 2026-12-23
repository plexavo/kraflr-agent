import type { ResearchRunStatus } from './research-run.ts'
import type { EvidenceTag, LeadStatus } from './evidence.ts'
import type { SecurityHypothesis } from './security-lead.ts'

export interface ResearchBrief {
  panelId: string
  panelName: string
  scopeVersion: number
  latestRun: {
    id: string; objective: string; summary: string; phase: string; status: ResearchRunStatus; scopeVersion: number
    tasks: { agent: string; status: string; objective: string; result: string }[]
  } | null
  /**
   * The research journal in brief: where the investigation stands and what is still open, so a session picks up the thread
   * instead of starting again. The full version is `kraflr agent state`.
   */
  method: {
    stage: string; stageReason: string; proofLevel: number; records: number
    openAnomalies: { id: string; what: string; nextQuestion: string }[]
    openHypotheses: { id: string; claim: string; test: string; alternatives: string[] }[]
    unknowns: string[]
    openCoverage: { id: string; surface: string; riskArea: string; outcome: string }[]
    lastCheckpoint: { id: string; purpose: string; unknown: string; stopReason: string } | null
  }
  openLeads: { id: string; title: string; path: string; startLine: number; endLine: number; scopeVersion: number; nextAction: string; security?: SecurityHypothesis }[]
  decisions: { leadId: string; title: string; status: LeadStatus; tag?: EvidenceTag | null; note: string; nextAction: string; savedAt: string }[]
  deadEnds: { text: string; scopeVersion: number }[]
  nextSteps: string[]
}
