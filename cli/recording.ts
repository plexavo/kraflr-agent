import type { ResearchStore } from '../server/db.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'
import { stageLabels } from '../shared/investigation.ts'
import { proofLevelLabels } from '../shared/journal.ts'
import { buildContextPack, packSummary } from '../server/context-pack.ts'
import { proofCeiling } from './journal-commands.ts'

/** Tool calls with nothing recorded before a running agent is reminded, and again after every further batch. */
export const remindEvery = 15
/** Tool calls with nothing recorded before a turn is held once, so the agent can record before it ends. */
export const holdAfter = 8
/** How long after its first prompt a session may go without reading the saved state before the researcher is told. */
export const adoptionGraceMs = 120_000

const recordCommands = 'a new suspicion: `kraflr agent lead`; tested and it does not hold: `kraflr agent kill <lead-id> --tested "…" --reason "…"`; proven with a control case: `kraflr agent confirm`; new endpoints or tested areas: `kraflr agent map --file map.md --append`; a step in the method (what you saw, an anomaly, a hypothesis, an experiment): `kraflr agent note <type>`'

/** A call that looks at the target. Kraflr's own commands and status checks are bookkeeping; file reads count only where reading is the research. */
export function isProbe(panelType: string, tool: string, summary: string) {
  if (tool === 'Bash') return !/kraflr(?:\.mjs)?["']?\s+agent\b/.test(summary)
  if (tool === 'WebFetch') return true
  if (tool.startsWith('mcp__kraflr__')) return !tool.endsWith('burp_status')
  return tool === 'Read' && panelType === 'source'
}

/**
 * The compiled state, short enough to sit in front of every prompt. Every agent kind is given the same text: Claude Code and Cline receive it
 * through their own prompt hooks, and a managed OpenCode turn carries it at the head of the prompt Kraflr sends, because OpenCode has no hook to
 * answer. One function, so what an agent is told does not depend on which CLI picked up the panel.
 */
export function compiledContext(store: Pick<ResearchStore, 'listEvidence' | 'readPanel' | 'readStage' | 'listJournal' | 'openLeadsForBrief'>, agent: AgentTerminalInfo) {
  const page = store.listEvidence(agent.panelId, 0, 'lead')
  const open = page.leads.filter((lead) => lead.scopeVersion === agent.scopeVersion)
  const listed = open.slice(0, 8).map((lead) => `- ${lead.id} ${lead.title}`)
  const stage = store.readStage(agent.panelId)
  const pack = packSummary(buildContextPack(store as ResearchStore, agent.panelId, '', agent.parent ? 'full' : 'child'))
  return [
    `Kraflr state: stage ${stageLabels[stage.stage]} · ${proofLevelLabels[proofCeiling(store as ResearchStore, agent.panelId)]}.`,
    `Record for this panel: ${page.counts.lead} open lead(s), ${page.counts.killed_lead} killed, ${page.counts.finding} Finding(s).`,
    ...listed, ...(open.length > listed.length || page.more ? ['(`kraflr agent state` lists the rest.)'] : []),
    ...(pack.openHypotheses.length ? [`Open hypothesis: ${pack.openHypotheses[0]!.id} — ${pack.openHypotheses[0]!.claim}. Its test: ${pack.openHypotheses[0]!.test}`] : []),
    ...(pack.openAnomalies.length ? [`Open anomaly: ${pack.openAnomalies[0]}`] : []),
    ...(pack.conflicts.length ? [`Conflicting records: ${pack.conflicts[0]}`] : []),
    `Next action from the record: ${pack.nextAction}`,
    `Record as you work in this turn, without being asked. For ${recordCommands}.`,
  ].join('\n')
}

/**
 * Keeps agents recording while the researcher drives them with their own prompts. The instructions every session starts with fade in a long
 * conversation, so Claude Code's own hooks carry a short reminder back: with each prompt, after a run of tool calls that recorded nothing, and
 * once before such a turn ends. KRAFLR_REMINDERS=off turns all three off.
 *
 * It also watches whether a session ever read the saved state. That is a signal to the researcher, never a block: Kraflr cannot make a model
 * read anything, and a pane that says "state not read" is more honest than a gate that pretends otherwise.
 */
export function createRecordingReminders(store: Pick<ResearchStore, 'listEvidence' | 'readPanel' | 'readStage' | 'listJournal' | 'openLeadsForBrief'>,
  enabled = process.env.KRAFLR_REMINDERS !== 'off') {
  const sessions = new Map<string, { unrecorded: number; heldReply?: string; stateRead?: boolean; firstPromptAt?: number }>()
  const session = (id: string) => { let value = sessions.get(id); if (!value) sessions.set(id, value = { unrecorded: 0 }); return value }

  const promptContext = (agent: AgentTerminalInfo) => compiledContext(store, agent)

  return {
    /** The agent saved a lead, a confirmation, a kill, a journal record or the map. */
    recorded(agentId: string) { session(agentId).unrecorded = 0 },
    /** The agent asked Kraflr what the state is. This is what the adoption check waits for. */
    readState(agentId: string) { session(agentId).stateRead = true },
    /**
     * Whether this session has read the saved state since it started working. Shown on the pane and in the attention list
     * once a session has been given a prompt and has had time to look.
     */
    adoption(agent: AgentTerminalInfo, now = Date.now()) {
      const state = sessions.get(agent.id)
      const stateRead = Boolean(state?.stateRead)
      if (stateRead || !state?.firstPromptAt || now - state.firstPromptAt < adoptionGraceMs) return { stateRead }
      return { stateRead, methodWarning: 'Has not read the saved state (`kraflr agent state`) since it started. It may be working from the conversation alone.' }
    },
    /** A tool call the agent's hook reported. Returns a reminder when one is due. */
    tool(agent: AgentTerminalInfo, panelType: string, tool: string, summary: string) {
      if (!isProbe(panelType, tool, summary)) return
      const state = session(agent.id)
      state.unrecorded++
      if (!enabled || agent.kind !== 'claude' || state.unrecorded % remindEvery) return
      return `Kraflr: ${state.unrecorded} tool calls since anything was recorded. Before you go on, record what they showed. For ${recordCommands}. If there is truly nothing to record, carry on.`
    },
    /**
     * A lifecycle event on its way to the runtime. `assigned` means Kraflr is waiting for this turn's reply as a report, which must arrive
     * untouched, so such a turn is never held. A held turn is not delivered yet: its reply is kept and joined to the one that ends the turn.
     */
    async hook(agent: AgentTerminalInfo, params: { name: string; text?: string; continuing?: boolean }, assigned: boolean, deliver: (params: any) => Promise<unknown>) {
      const state = session(agent.id), claude = agent.kind === 'claude'
      if (params.name === 'TaskComplete' && enabled && claude && !assigned && !params.continuing && state.unrecorded >= holdAfter) {
        const count = state.unrecorded
        state.unrecorded = 0; state.heldReply = params.text
        return { hold: `Kraflr: before you finish, ${count} tool calls have nothing recorded. For ${recordCommands}. Record what applies, then end with one line saying what you saved, or that there was nothing to record. Do not repeat your answer.` }
      }
      if (/^(?:TaskComplete|TaskError|TaskCancel)$/.test(params.name) && state.heldReply) {
        params = { ...params, text: [state.heldReply, params.text].filter(Boolean).join('\n\n') }
        state.heldReply = undefined
      }
      if (/^(?:UserPromptSubmit|TaskStart)$/.test(params.name)) {
        state.heldReply = undefined
        state.firstPromptAt ??= Date.now()
      }
      const result = await deliver(params)
      if (!enabled) return result
      // Kraflr puts the compiled state in front of the session itself, rather than relying on the agent to ask for it. Every hook-capable kind gets
      // it: SessionStart is Claude Code's name for the start of a session, TaskStart is Cline's. Each adapter renders it in its own reply shape.
      if (params.name === 'SessionStart' || params.name === 'TaskStart') return { context: promptContext(agent) }
      if (params.name !== 'UserPromptSubmit') return result
      return { context: promptContext(agent) }
    },
  }
}
