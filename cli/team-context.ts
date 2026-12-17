import { join } from 'node:path'
import { shellQuote } from './commands.ts'
import type { AgentTerminalInfo } from '../shared/agent-terminal.ts'
import type { ActiveResearch } from '../shared/investigation.ts'
export const teamFileName='KRAFLR_TEAM.json'
export function agentBridgeCommand(node:string,entry:string,windows=process.platform==='win32'){
 const quote=(value:string)=>"'"+value.replaceAll("'","''")+"'"
 return windows?`& ${quote(node)} ${quote(entry)} agent`:`${shellQuote(node)} ${shellQuote(entry)} agent`
}
export function teamInstructions(cwd:string,node:string,entry:string,windows=process.platform==='win32'){
 return [
  'You are running INSIDE Kraflr as a managed agent in a research panel. Not seeing graphical controls does not mean Kraflr is unavailable.',
  `Before claiming who is present or assigning work, read ${join(cwd,teamFileName)} with your native file-read tool. Kraflr refreshes this credential-free file when the live team or assignments change. It contains your actual role, worker IDs and same-panel teammates.`,
  'A teammate whose prompt is busy still exists; Kraflr queues its work until ready. A shell failure is not evidence that no teammates exist.',
  'Kraflr does not assign work to your teammates for you. A Child works only on what you send it with `send`, and only if you choose to.',
  `Direct bridge command prefix for this session: ${agentBridgeCommand(node,entry,windows)}`,
  'Append team, inbox, ask <id-or-unique-name> "question", send <id-or-unique-name> "task", note "progress", map [--file map.md | --text "..."] [--append], lead --title "..." --path "..." [--lines 10-20] --why "..." --hypothesis "..." --attack "..." --impact "..." [--id <lead id>], confirm <lead-id> --proof "..." --control "..." (only for a lead you proved beyond doubt), or record --file report.json. Run one command at a time. Kraflr delivers the reply to a send into your prompt when you are idle, so there is no need to poll the inbox.',
  ...(windows?['This prefix is Windows PowerShell syntax: keep the leading & before the quoted executable. Do not add ||, &&, POSIX fallbacks or cmd.exe quoting; Windows PowerShell 5.1 rejects them. An error must be reported as an error, not interpreted as an empty team.']:[]),
  'None of these — lead, kill, confirm, team, inbox, ask, send, note, map, record — is a callable tool or function, and there is no tool named kraflr or kraflr agent. Always run the full bridge command above through your own shell tool. A direct function/tool call to any of these names does not exist, will be rejected before Kraflr ever sees it, and silently loses whatever you were recording.',
  'A title, explanation or proof containing a quote, apostrophe or semicolon can break a hand-quoted shell command. For lead, confirm and kill, you can skip quoting that text entirely: write the fields as a flat JSON object (for example {"title":"...","why":"..."}) to a file in your scratch folder with your native file-write tool, then run the bridge command with --file that-file.json in place of --title/--why/etc.',
  'Use `lead` to record a lead as you find it. kraflr-result is NOT a tool or shell command: it is only the language tag of an optional fenced JSON block in your reply, which Kraflr also reads for leads you did not record.',
 ].join('\n')
}
export function teamContext(self:AgentTerminalInfo,agents:AgentTerminalInfo[],research:ActiveResearch[]){
 const team=agents.filter(agent=>agent.panelId===self.panelId&&agent.scopeVersion===self.scopeVersion&&agent.state==='running')
 const children=team.filter(agent=>!agent.parent&&agent.chat&&!agent.modelSelectionRequired)
 const member=(agent:AgentTerminalInfo)=>({id:agent.id,label:agent.label,kind:agent.kind,role:agent.parent?'parent':'child',...(agent.parent?{}:{workerId:children.some(child=>child.id===agent.id)?'worker-'+(children.findIndex(child=>child.id===agent.id)+1):null}),ready:agent.promptReady!==false&&!agent.modelSelectionRequired,reason:agent.modelSelectionRequired?'Confirm model':agent.readinessReason??null})
 return {runtime:'Kraflr',panelId:self.panelId,scopeVersion:self.scopeVersion,self:member(team.find(agent=>agent.id===self.id)??self),team:team.map(member),coordinator:{reportFormat:'One literal fenced kraflr-result JSON block; not a tool',active:research.filter(run=>run.panelId===self.panelId).map(run=>({parentId:run.parentId,phase:run.phase,assignments:run.assignments.map(task=>({sessionId:task.sessionId,status:task.status}))}))}}
}
