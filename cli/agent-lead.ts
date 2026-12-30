import { randomUUID } from 'node:crypto'
import { StoreError, type ResearchStore } from '../server/db.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'
import { report } from '../server/research-team.ts'
import { recordId } from './agent-records.ts'
import { agentClosureRequested, agentConfirmed, agentKilled, closureRejected, closureRequest, isOpenLead, severities, type Severity } from '../shared/evidence.ts'
import { duplicateAt, stopReasons, textOverlap } from '../shared/journal.ts'
import { latestCheckpoint, requireSourceReady } from './journal-commands.ts'

const secureFields = [['--hypothesis', 'hypothesis'], ['--attack', 'attack'], ['--impact', 'impact']] as const

/**
 * `kraflr agent lead/confirm/kill --file name.json`: the same flags as a flat JSON object, read from a file the agent wrote with its own
 * file-write tool. This exists so free text with a quote, apostrophe or semicolon never has to survive being hand-quoted into a shell
 * command. Anything other than a flat object of strings is refused with a message that says exactly what is wrong.
 */
export function parseFileFlags(sub: string, text: string): Record<string, string> {
  let data: unknown
  try { data = JSON.parse(text) }
  catch { throw new StoreError(400, `${sub}.json must be valid JSON: a flat object of flag names to plain text, e.g. {"title":"...","why":"..."}. Write it with your file-write tool, not a shell command.`) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new StoreError(400, `${sub}.json must be a flat JSON object of flag names to plain text (no nested objects or arrays).`)
  const flags: Record<string, string> = {}
  for (const [field, value] of Object.entries(data as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new StoreError(400, `${sub}.json field "${field}" must be a plain text value.`)
    flags[field] = value
  }
  return flags
}

/**
 * `kraflr agent lead`: one lead, saved the moment the agent has it. It needs no finished turn, no report block and no idle panel, so an agent
 * records what it finds while it keeps working. A recorded lead becomes a Finding through `kraflr agent confirm`, an approved test or the researcher.
 */
export function recordLead(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>, redact: (text: string) => string = (text) => text) {
  const field = (name: string, max: number) => typeof params[name] === 'string' ? redact(params[name] as string).trim().slice(0, max) : ''
  const title = field('title', 160), path = field('path', 500), why = field('why', 2400), plain = field('plain', 1200), id = field('id', 80)
  const security = { hypothesis: field('hypothesis', 1200), attackPath: field('attack', 1200), impact: field('impact', 1200) }
  const missing = [['--title', title], ['--path', path], ['--plain', plain], ['--why', why], ['--hypothesis', security.hypothesis], ['--attack', security.attackPath], ['--impact', security.impact]]
    .filter(([, value]) => !value).map(([name]) => name)
  if (missing.length) throw new StoreError(400, 'A lead needs ' + missing.join(', ') + '.')
  if (plain.length < 30) throw new StoreError(400, '--plain must be at least 30 characters of plain-English explanation anyone could follow.')
  const short = secureFields.filter(([, name]) => field(name, 1200).length < 12).map(([flag]) => flag)
  if (short.length) throw new StoreError(400, short.join(', ') + ' must be at least 12 characters of real explanation.')
  const given = field('lines', 20), lines = /^(\d{1,6})(?:-(\d{1,6}))?$/.exec(given)
  if (given && !lines) throw new StoreError(400, '--lines must look like 10 or 10-20.')
  const startLine = lines ? Number(lines[1]) : 1, endLine = lines ? Number(lines[2] ?? lines[1]) : 1
  const parsed = report('```kraflr-result\n' + JSON.stringify({ summary: title, leads: [{ kind: 'lead', title, explanation: why, plainExplanation: plain, path, startLine, endLine, ...(id ? { id } : {}), security }] }) + '\n```')
  if (parsed.leads.length !== 1 || parsed.leads[0]!.kind !== 'lead') throw new StoreError(400, 'The lead was not valid. Keep --lines within 120 lines and --path a short file path or endpoint.')
  requireSourceReady(store, agent, true)
  // Checked before it is written, and only ever reported: Kraflr's own dedup already merges genuine repeats of the same
  // location, so this is about the same suspicion written twice in different words, which only a reader can judge.
  const alike = id ? undefined : store.openLeadsForBrief(agent.panelId)
    .map((item) => store.readEvidence(agent.panelId, item.id))
    .find((item) => item.scopeVersion === agent.scopeVersion && item.id !== id
      && textOverlap(`${title} ${plain} ${why}`, `${item.title} ${item.plainExplanation ?? ''} ${item.explanation}`) >= duplicateAt)
  const now = new Date().toISOString(), run = recordId(agent.id + ':lead:' + randomUUID())
  store.saveAgentRecord({ id: run, panelId: agent.panelId, parentId: agent.id, parentName: agent.label, scopeVersion: agent.scopeVersion!,
    purpose: 'conversation', objective: 'Lead recorded by ' + agent.label, status: 'completed', phase: 'Lead recorded', startedAt: now, endedAt: now,
    reply: title, summary: title, fullReply: why, leads: parsed.leads, tasks: [], deadEnds: [], nextSteps: [] })
  // The saved ID (an update or a repeat resolves to the original lead) is what confirm and kill take.
  let saved = ''
  try { saved = store.readEvidence(agent.panelId, id || run + ':0').id } catch { /* The lead is saved; its ID is in `kraflr agent context`. */ }
  const target = saved ? ' ' + saved : ' <lead-id>'
  return { recorded: true, title, ...(saved ? { id: saved } : {}),
    ...(alike && alike.id !== saved ? { similarTo: alike.id, note: `An open lead already reads very like this one: ${alike.id} — "${alike.title}" (${alike.path}), recorded by ${alike.agent}. Yours has been saved. If they are the same suspicion, say so to the researcher, or update that lead instead with --id ${alike.id}.` } : {}),
    hint: 'Keep working. Once you have proven this beyond doubt, run kraflr agent confirm' + target + ' --proof "..." --control "...". If your test rules it out, run kraflr agent kill' + target + ' --tested "..." --reason "...". Otherwise leave it as a lead.' }
}

/**
 * `kraflr agent kill`: the agent rules out a lead it has tested, or saves a dead end it never recorded as a lead. It must say what it tried and why
 * that rules the flaw out. Kraflr does not check the test, so the note is labelled as the agent's and the researcher can reopen the lead. An agent
 * cannot touch a Finding or overrule the researcher or a second agent that upheld the lead.
 */
export function killLead(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>, redact: (text: string) => string = (text) => text) {
  const field = (name: string, max: number) => typeof params[name] === 'string' ? redact(params[name] as string).trim().slice(0, max) : ''
  const given = field('id', 80), tested = field('tested', 1500), reason = field('reason', 600)
  if (tested.length < 40) throw new StoreError(400, '--tested must say what you actually tried and what came back, at least 40 characters.')
  if (reason.length < 20) throw new StoreError(400, '--reason must say why that result rules the flaw out, at least 20 characters.')
  let id = given
  if (!id) {
    const title = field('title', 160), path = field('path', 500)
    if (!title || !path) throw new StoreError(400, 'Name the lead: kraflr agent kill <lead-id> --tested "..." --reason "...". For a dead end that was never a lead, leave out the ID and add --title and --path.')
    const parsed = report('```kraflr-result\n' + JSON.stringify({ summary: title, leads: [{ kind: 'general', title, explanation: tested, path, startLine: 1, endLine: 1 }] }) + '\n```')
    if (parsed.leads.length !== 1) throw new StoreError(400, 'Keep --path a short file path or endpoint.')
    const now = new Date().toISOString(), run = recordId(agent.id + ':dead-end:' + randomUUID())
    store.saveAgentRecord({ id: run, panelId: agent.panelId, parentId: agent.id, parentName: agent.label, scopeVersion: agent.scopeVersion!,
      purpose: 'conversation', objective: 'Dead end recorded by ' + agent.label, status: 'completed', phase: 'Dead end recorded', startedAt: now, endedAt: now,
      reply: title, summary: title, fullReply: tested, leads: parsed.leads, tasks: [], deadEnds: [], nextSteps: [] })
    id = run + ':0'
  }
  const lead = store.readEvidence(agent.panelId, id)
  if (lead.tag === 'killed_lead') return { killed: true, id: lead.id, hint: 'This lead is already in Killed leads.' }
  if (lead.tag === 'finding') throw new StoreError(409, 'This is a Finding. Only the researcher can move it; tell them what you saw.')
  if (given && !isOpenLead(lead)) throw new StoreError(409, 'Only an open lead can be killed.')
  if (lead.scopeVersion !== agent.scopeVersion) throw new StoreError(409, 'This lead was recorded under an earlier scope. Only the researcher can close it.')
  if (lead.reviews.some((review) => review.tag === 'finding' || review.status === 'closed')) throw new StoreError(409, 'The researcher already changed this lead’s status. Only the researcher can close it now.')
  if (lead.reviews.some((review) => /^(?:Challenge|Verify) by .{1,80}?: (?:holds|confirmed)\./.test(review.note))) throw new StoreError(409, 'A second check upheld this lead. Report your evidence to the researcher, who decides.')
  // A dead end the agent is recording for the first time is a record of work done, not a thread being dropped: it goes
  // straight into Killed leads, as it always has. Making that need a checkpoint would only discourage recording dead ends.
  if (!given) {
    const note = `${agentKilled}${agent.label} (reported by the agent; Kraflr did not check it independently).\nTested: ${tested}\nReason: ${reason}`
    store.saveLeadReview(agent.panelId, lead.id, { expectedVersion: lead.reviews[0]?.version ?? 0, status: 'closed', tag: 'killed_lead', note, nextAction: '' })
    return { killed: true, id: lead.id, title: lead.title, hint: 'Saved in Killed leads with your reason. The researcher can reopen it.' }
  }
  const pending = closureRequest(lead, lead.reviews)
  if (pending) {
    return { requested: true, id: lead.id, title: lead.title, awaitingResearcher: true,
      hint: 'You have already asked to close this lead and the researcher has not decided yet. Leave it with them and carry on with something else.' }
  }
  // Closing a lead somebody is tracking is a pivot: it needs the written account first, and then the researcher. The lead
  // stays open in the meantime, with everything the agent tried attached to it, so no thread is dropped unseen.
  const checkpoint = latestCheckpoint(store, agent.panelId, 'closure', lead.id)
  // A researcher who said no has to be answered with new work, not with the same case put again.
  const refused = lead.reviews.find((review) => review.note.startsWith(closureRejected))
  if (refused && (!checkpoint || checkpoint.createdAt <= refused.savedAt)) {
    throw new StoreError(409, `The researcher already declined to close this lead${refused.nextAction ? `: ${refused.nextAction}` : '.'}\nDo that work, record a new closure checkpoint for ${lead.id} describing it, and then ask again.`)
  }
  if (!checkpoint) {
    throw new StoreError(409, [
      `Closing a lead needs a checkpoint behind it. Record one for this lead first:`,
      `  kraflr agent checkpoint --purpose closure --lead ${lead.id} \\`,
      `    --investigated "what you looked at" --verified "what you established" \\`,
      `    --rejected "which hypotheses you ruled out" --unknown "what you still do not know" \\`,
      `    --reason "why this lead should be closed" --stop-reason hypothesis_exhausted`,
      `Stop reasons: ${stopReasons.join(', ')}. "Low expected value, with evidence" and "time limit" are real answers — this gate asks for a written reason, not for endless work.`,
      `Then run your kill command again; it records the request and the researcher makes the final call.`,
    ].join('\n'))
  }
  const note = `${agentClosureRequested}${agent.label} (reported by the agent; Kraflr did not check it independently).\nTested: ${tested}\nReason: ${reason}\nCheckpoint: ${checkpoint.id} — still unknown: ${checkpoint.payload.unknown}`
  store.saveLeadReview(agent.panelId, lead.id, { expectedVersion: lead.reviews[0]?.version ?? 0, status: 'open', tag: 'lead', note,
    nextAction: 'The researcher decides: approve the closure or reject it and keep the lead open.' })
  return { requested: true, id: lead.id, title: lead.title, awaitingResearcher: true, checkpoint: checkpoint.id,
    hint: 'Recorded as a closure request with your checkpoint. The lead stays open until the researcher approves it, so do not treat it as closed. Carry on with something else.' }
}

/**
 * `kraflr agent confirm`: the agent moves a lead it has proven to Findings. It must show what it observed and a control case that behaved
 * differently. Kraflr does not check the proof itself, so the Finding is labelled as the agent's and the researcher can move it back. An agent
 * cannot overrule the researcher or a second agent that failed to confirm the lead.
 */
export function confirmLead(store: ResearchStore, agent: AgentTerminalInfo, params: Record<string, unknown>, redact: (text: string) => string = (text) => text) {
  const field = (name: string, max: number) => typeof params[name] === 'string' ? redact(params[name] as string).trim().slice(0, max) : ''
  const id = field('id', 80), proof = field('proof', 1500), control = field('control', 600)
  const severity = field('severity', 20).toLowerCase() as Severity | ''
  if (!id) throw new StoreError(400, 'Name the lead: kraflr agent confirm <lead-id> --proof "..." --control "..." --severity critical|high|medium|low. Lead IDs are in kraflr agent context.')
  if (proof.length < 80) throw new StoreError(400, '--proof must show what you actually did and observed (the real request and response, or the command and its output), at least 80 characters. Reading code is not proof.')
  if (control.length < 30) throw new StoreError(400, '--control must describe the control case and how its result differed, at least 30 characters.')
  if (!severity) throw new StoreError(400, '--severity is required: pick critical, high, medium or low based on real impact (not on how interesting the bug is).')
  if (!severities.includes(severity as Severity)) throw new StoreError(400, '--severity must be one of critical, high, medium, low.')
  const lead = store.readEvidence(agent.panelId, id)
  if (lead.tag === 'finding') return { confirmed: true, id: lead.id, hint: 'This lead is already a Finding.' }
  if (!isOpenLead(lead)) throw new StoreError(409, 'Only an open lead can be confirmed.')
  if (lead.scopeVersion !== agent.scopeVersion) throw new StoreError(409, 'This lead was recorded under an earlier scope. Check it again, record it with kraflr agent lead, then confirm the new lead.')
  if (lead.reviews.some((review) => review.tag === 'finding' || review.status === 'closed')) throw new StoreError(409, 'The researcher already changed this lead’s status. Only the researcher can accept it now.')
  const disputed = lead.reviews.find((review) => /^(?:Challenge|Verify) by /.test(review.note))
  if (disputed && /^(?:Challenge|Verify) by .{1,80}?: (?:does not hold|not confirmed)\./.test(disputed.note)) throw new StoreError(409, 'A second check did not confirm this lead. Report your evidence to the researcher, who decides.')
  const note = `${agentConfirmed}${agent.label} (reported by the agent; Kraflr did not check it independently).\nProof: ${proof}\nControl: ${control}`
  store.saveLeadReview(agent.panelId, lead.id, { expectedVersion: lead.reviews[0]?.version ?? 0, status: 'open', tag: 'finding', severity: severity as Severity, note, nextAction: lead.reviews[0]?.nextAction ?? '' })
  return { confirmed: true, id: lead.id, title: lead.title, severity, hint: 'Saved in Findings with its severity, labelled as your confirmation. Tell the researcher in plain English what you proved.' }
}

/**
 * Flags a record may be given more than once, each adding a line rather than replacing what came before, so
 * `--fact a --fact b` records two statements. Every other flag keeps the behaviour it has always had: the last one wins.
 */
const repeatable = new Set(['fact', 'inference', 'unknown', 'explanation', 'explanations', 'alternatives', 'observations', 'assumptions'])

/**
 * `--flag value value` pairs as an agent actually types them: an unquoted value may run to several words, and a value may
 * carry any punctuation except a leading `--`. This is the only thing standing between what an agent wrote and what Kraflr
 * saves, so it is deliberately dull and has no escaping rules of its own — `--file` exists for text that fights a shell.
 */
export function parseFlags(input: string[]): Record<string, string> {
  const flags: Record<string, string> = {}
  let key = ''
  for (const arg of input) {
    if (/^--[a-z][a-z-]*$/.test(arg)) {
      key = arg.slice(2)
      if (repeatable.has(key) && flags[key]) flags[key] += '\n'
      else flags[key] = ''
      continue
    }
    if (!key) continue
    const current = flags[key] ?? ''
    flags[key] = current.endsWith('\n') || !current ? current + arg : current + ' ' + arg
  }
  return Object.fromEntries(Object.entries(flags)
    .map(([name, value]) => [name, value.split('\n').map((line) => line.trim()).join('\n').trim()]))
}

/** One flag's value, for a command that takes a single option rather than a record's worth of them. */
export function flagValue(input: string[], name: string) {
  const at = input.indexOf(name)
  return at >= 0 ? input.slice(at + 1).filter((part) => !part.startsWith('--')).join(' ') : undefined
}
