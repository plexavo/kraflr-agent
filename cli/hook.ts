import { RpcClient } from './ipc.ts'
import { unrestrictedClone, unrestrictedCloneRefusal } from '../shared/source-acquisition.ts'
let raw = ''
for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 1024 * 1024) break }
try {
  const event = JSON.parse(raw || '{}')
  const client = new RpcClient({ socket: process.env.KRAFLR_SOCKET ?? '', token: process.env.KRAFLR_AGENT_TOKEN ?? '', agent: process.env.KRAFLR_AGENT_ID })
  const names: Record<string,string> = { agent_start:'TaskStart', prompt_submit:'UserPromptSubmit', agent_end:'TaskComplete', agent_error:'TaskError', agent_abort:'TaskCancel' }
  const name = event.hookName ?? event.hookEventName ?? process.argv[2]
  if(name==='tool_call'||name==='PreToolUse'){
    client.close()
    const tool=event.tool_call?.name??event.preToolUse?.toolName
    const refuse=(errorMessage:string)=>{process.stdout.write(JSON.stringify({cancel:true,errorMessage})+'\n');process.exit(0)}
    if(typeof tool==='string'&&/^(team_|spawn_agent$|delegate$|delegate_task$|task$|send_message$)/.test(tool)){
      refuse('Use existing Kraflr teammates through kraflr agent context / ask. Untracked agent creation and native team handoffs are disabled.')
    }
    const repository=process.env.KRAFLR_SOURCE_REPOSITORY,input=event.tool_call?.input??event.preToolUse?.parameters??{}
    // Cline's shell tools take a command string or a list of them.
    const commands=[input,...Object.values(input??{})].flat().map(item=>typeof item==='string'?item:(item as {command?:unknown}|null)?.command).filter((item):item is string=>typeof item==='string')
    if(repository&&commands.some(command=>unrestrictedClone(command,repository)))refuse(unrestrictedCloneRefusal)
    process.stdout.write('{}\n');process.exit(0)
  }
  try {
    const answer = await client.call('hook', { name: names[name] ?? name,
      sessionId: event.sessionContext?.rootSessionId ?? event.sessionId ?? event.taskId, text: event.turn?.outputText ?? event.result?.text ?? event.outputText ?? '',
      prompt:event.userPromptSubmit?.prompt,timestamp:event.timestamp,
      status: event.result?.status ?? event.turn?.status }, 3000) as { context?: unknown } | undefined
    // Kraflr puts the saved state in front of the session at its start and again with every prompt, so the method does not depend on the agent
    // remembering to ask. Cline reads it from `contextModification`, which it caps at 50000 characters; `context` is accepted too, so both are sent.
    if ((name === 'prompt_submit' || name === 'agent_start' || name === 'UserPromptSubmit' || name === 'TaskStart') && typeof answer?.context === 'string') {
      const text = answer.context.slice(0, 49_000)
      process.stdout.write(JSON.stringify({ contextModification: text, context: text }) + '\n')
      process.exit(0)
    }
  } finally { client.close() }
} catch { /* A detached/unavailable client must not change a native tool decision. */ }
process.stdout.write('{}\n')
