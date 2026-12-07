import { RpcClient } from './ipc.ts'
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
    process.stdout.write('{}\n');process.exit(0)
  }
  try { await client.call('hook', { name: names[name] ?? name,
    sessionId: event.sessionContext?.rootSessionId ?? event.sessionId ?? event.taskId, text: event.turn?.outputText ?? event.result?.text ?? event.outputText ?? '',
    prompt:event.userPromptSubmit?.prompt,timestamp:event.timestamp,
    status: event.result?.status ?? event.turn?.status }, 3000) } finally { client.close() }
} catch { /* A detached/unavailable client must not change a native tool decision. */ }
process.stdout.write('{}\n')
