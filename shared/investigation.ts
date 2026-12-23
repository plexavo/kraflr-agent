import type { AgentTerminalInfo } from './agent-terminal.ts'

/**
 * Where an investigation stands, kept in the database and not in any conversation. A model restart, a different model or a
 * different adapter picks up the same stage; nothing about a session resets it.
 *
 * The working stages run in order. The side states are the honest endings and pauses, and they sit outside that order.
 */
export const workingStages = ['SCOPE', 'APP_INTEL', 'OBSERVE', 'HYPOTHESIS', 'INVESTIGATE', 'VALIDATE', 'REPORT'] as const
export const sideStages = ['PAUSED', 'BLOCKED', 'INCONCLUSIVE', 'ARCHIVED', 'COMPLETED'] as const
export const stages = [...workingStages, ...sideStages] as const
export type Stage = typeof stages[number]
export type WorkingStage = typeof workingStages[number]
export const defaultStage: Stage = 'SCOPE'

export const stageLabels: Record<Stage, string> = {
  SCOPE: 'Scope', APP_INTEL: 'Understanding the application', OBSERVE: 'Observing',
  HYPOTHESIS: 'Forming hypotheses', INVESTIGATE: 'Investigating', VALIDATE: 'Validating', REPORT: 'Reporting',
  PAUSED: 'Paused', BLOCKED: 'Blocked', INCONCLUSIVE: 'Inconclusive', ARCHIVED: 'Archived', COMPLETED: 'Completed',
}

export const stageDescriptions: Record<Stage, string> = {
  SCOPE: 'Authorization is being written down. Nothing is tested yet.',
  APP_INTEL: 'Understanding what the application is and does, before testing it.',
  OBSERVE: 'Recording what the application actually does, neutrally.',
  HYPOTHESIS: 'Turning anomalies into claims that could be wrong, each with alternatives and a test.',
  INVESTIGATE: 'Running the smallest safe test that separates a hypothesis from its alternatives.',
  VALIDATE: 'Reproducing a confirmed flaw and having it independently challenged.',
  REPORT: 'Writing it up.',
  PAUSED: 'Set down on purpose; the state is kept so it can be resumed.',
  BLOCKED: 'Cannot continue until something outside this investigation changes.',
  INCONCLUSIVE: 'Closed without an answer, with the attempts and the remaining unknowns written down.',
  ARCHIVED: 'Kept for the record and no longer worked on.',
  COMPLETED: 'Finished, with its findings recorded.',
}

/** Stages the researcher alone may set, and only once a checkpoint explains why. An agent may request one; it cannot take it. */
export const ownerOnlyStages = ['COMPLETED', 'INCONCLUSIVE', 'ARCHIVED'] as const
export const isOwnerOnlyStage = (stage: Stage) => (ownerOnlyStages as readonly string[]).includes(stage)
export const isWorkingStage = (stage: Stage): stage is WorkingStage => (workingStages as readonly string[]).includes(stage)
/** Position in the working order, or -1 for a side state, which is neither forward nor back. */
export const stageOrder = (stage: Stage) => (workingStages as readonly string[]).indexOf(stage)
/** A move to an earlier working stage. Allowed — the method expects it — but it always needs a reason. */
export function isBackwardMove(from: Stage, to: Stage) {
  const a = stageOrder(from), b = stageOrder(to)
  return a >= 0 && b >= 0 && b < a
}

export interface StageRecord {
  panelId: string
  version: number
  stage: Stage
  reason: string
  agentId: string | null
  agentLabel: string
  model: string
  movedAt: string
}

export interface LeadCounts {
  panelId: string
  total: number
  closed: number
  findings: number
}

export interface ActiveResearch {
  panelId: string
  parentId: string
  objective: string
  phase: string
  assignments: { sessionId: string; objective: string; status: string }[]
}

export interface InvestigationSnapshot {
  counts: LeadCounts[]
  sessions: AgentTerminalInfo[]
  research: ActiveResearch[]
}
