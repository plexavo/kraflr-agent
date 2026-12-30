import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { openSync, closeSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { address, RpcClient } from './ipc.ts'
import { flagValue, parseFileFlags, parseFlags } from './agent-lead.ts'
import { scratchFile } from './scratch-file.ts'
import { journalTypes, type JournalType } from '../shared/journal.ts'

const root=fileURLToPath(new URL('../',import.meta.url))
const args=process.argv.slice(2)
const at=args.indexOf('--data-dir')
if(at>=0&&!args[at+1]?.trim())throw new Error('Provide a data folder after --data-dir.')
const dataDir=resolve(at>=0?args.splice(at,2)[1]??'':process.env.KRAFLR_DATA_DIR??(existsSync(join(root,'data','kraflr.sqlite'))?join(root,'data'):join(process.platform==='win32'?process.env.LOCALAPPDATA??homedir():process.env.XDG_STATE_HOME??join(homedir(),'.local','state'),'Kraflr','data')))
const command=args.shift()??'tui'
/** The native terminal module is the one dependency that can be missing after an install (it is built on Linux). Say so plainly instead of crashing the runtime with a stack trace in its log. */
function nativeTerminalProblem(){
  try{createRequire(import.meta.url)('node-pty');return undefined}
  catch(error){return 'The native terminal module (node-pty) is not built, so agents cannot be started: '+(error instanceof Error?error.message.split('\n')[0]:'unknown error')+'. Run: node scripts/ensure-native-terminal.mjs (needs Python 3, make and a C++ compiler on Linux).'}
}
if(command==='--core'){
  const{runCore}=await import('./core.ts');await runCore(dataDir)
}else if(command==='--help'||command==='help'||command==='-h'){
  console.log('Kraflr — terminal-first security research\n\n  kraflr                  Open the terminal workspace\n  kraflr attach ID         Open an existing agent in this terminal\n  kraflr status           Runtime and active agents (JSON)\n  kraflr panels           List research panels (--json for the full records)\n  kraflr delete NAME      Delete one research panel by name or ID\n  kraflr delete all panels  Delete every research panel\n  kraflr backup [LABEL]   Copy this workspace (database, maps, traffic) into backups/\n  kraflr doctor           Check runtime, agents and platform\n  kraflr stop             Stop this workspace runtime and agents\n  kraflr install          Install per-user command shims\n  kraflr upgrade          Install the latest release (Linux and WSL2)\n  kraflr uninstall        Remove Kraflr, keeping data (--purge deletes it too)\n  kraflr --version        Print the installed version\n  kraflr --data-dir PATH  Choose a separate data directory\n\nInside the workspace: click controls, or use Tab and Enter.\nAgents run in independent panes inside Kraflr. Click a pane to type; click navigation to return to controls.\nNative panes run your installed OpenCode, Cline and Claude Code with their own sign-ins.\nFour live agents maximum.\n')
}else if(command==='--version'||command==='-v'||command==='version'){
  const{packageVersion}=await import('./maintenance.ts');console.log(await packageVersion(root))
}else if(command==='backup'){
  // Safe while the runtime is live: VACUUM INTO reads through the write-ahead log and writes a separate file.
  const{backupWorkspace,describeBackup,restoreInstructions}=await import('./backup.ts')
  const result=backupWorkspace(dataDir,args[0]?.replace(/[^a-z0-9-]/gi,'').slice(0,40)||'manual')
  console.log(describeBackup(result));console.log(restoreInstructions(dataDir,result))
}else if(command==='delete'||command==='upgrade'||command==='uninstall'){
  const{runMaintenance}=await import('./maintenance.ts');await runMaintenance(command,args,{root,dataDir})
}else if(command==='install'){
  const{install}=await import('./install.ts');console.log(await install(root))
}else if(command==='agent'){
  const socket=process.env.KRAFLR_SOCKET,token=process.env.KRAFLR_AGENT_TOKEN,agent=process.env.KRAFLR_AGENT_ID
  if(!socket||!token||!agent)throw new Error('Agent commands are available only inside an agent launched by Kraflr.')
  const rpc=new RpcClient({socket,token,agent})
  /**
   * The flags for one command, from `--file name.json` in this session's scratch folder, from inline `--flag value` pairs, or
   * both. An inline flag after `--file` overrides the same field from the file.
   */
  async function collectFlags(sub:string,input:string[]):Promise<Record<string,string>>{
    const flags:Record<string,string>={}
    const fileAt=input.indexOf('--file')
    if(fileAt>=0){
      const path=input[fileAt+1]
      if(!path)throw new Error(`kraflr agent ${sub} --file needs a path, e.g. ${sub}.json, written in this session’s scratch folder.`)
      input.splice(fileAt,2)
      Object.assign(flags,parseFileFlags(sub,await scratchFile(['--file',path],`${sub} --file ${sub}.json`,16_000)))
    }
    return Object.assign(flags,parseFlags(input))
  }
  try{
    const sub=args.shift()??'context'
    let result:unknown
    if(sub==='context'||sub==='team')result=await rpc.call('context')
    else if(sub==='inbox')result=await rpc.call('inbox')
    else if(sub==='ask'||sub==='send'){const to=args.shift();result=await rpc.call(sub,{to,text:args.join(' ')},0x7fffffff)}
    // Where this investigation stands, compiled from the records rather than from the conversation. `--full` prints the markdown pack.
    else if(sub==='state')result=await rpc.call('state',{full:args.includes('--full'),task:flagValue(args,'--task')})
    else if(sub==='resume')result=await rpc.call('resume',{task:flagValue(args,'--task')})
    else if(sub==='stage'){
      const stage=args[0]&&!args[0].startsWith('--')?args.shift():undefined
      result=await rpc.call('stage',{stage,...parseFlags(args)})
    }
    else if(sub==='checkpoint')result=await rpc.call('checkpoint',await collectFlags('checkpoint',args))
    else if(sub==='refusal')result=await rpc.call('refusal',parseFlags(args))
    /**
     * `note` carries two things. With a known record type first (`note anomaly --what "…"`) it writes that typed record into
     * the research journal; with anything else it is the plain progress note it has always been, so every instruction and
     * habit from before typed records existed still does what it says.
     */
    else if(sub==='note'){
      const type=args[0]&&journalTypes.includes(args[0] as JournalType)?args.shift() as JournalType:undefined
      if(type)result=await rpc.call('journal',{type,...await collectFlags(type,args)})
      else if(!args.length)throw new Error('kraflr agent note "plain progress text", or kraflr agent note <'+journalTypes.join('|')+'> --flags. Run `kraflr agent note help` for the fields each record type needs.')
      else if(args[0]==='help'||args[0]==='--help')result={types:journalTypes}
      else result=await rpc.call('note',{text:args.join(' ')})
    }
    else if(sub==='source'){
      // `source` shows the clone folder and rules; `source register` after cloning; `source widen --folders … --reason …` after adding a folder.
      const action=args[0]&&!args[0].startsWith('--')?args.shift():undefined
      if(action&&action!=='register'&&action!=='widen')throw new Error('kraflr agent source [register | widen --folders "…" --reason "…"]')
      result=await rpc.call('source',{...parseFlags(args),action},0x7fffffff)
    }
    else if(sub==='map'){
      // `map` reads the saved attack-surface map. `map --file map.md` (from the session folder) or `map --text "..."` saves one; add --append to extend it.
      const append=args.includes('--append'),rest=args.filter(arg=>arg!=='--append')
      if(rest[0]==='--file')result=await rpc.call('map',{text:await scratchFile(rest,'map --file map.md [--append]',40_000),append})
      else if(rest[0]==='--text')result=await rpc.call('map',{text:rest.slice(1).join(' '),append})
      else result=await rpc.call('map',{})
    }
    else if(sub==='lead'||sub==='confirm'||sub==='kill'){
      // --flag value pairs; an unquoted value may span several words. `confirm` and `kill` take the lead ID first.
      const id=sub!=='lead'&&!args[0]?.startsWith('--')?args.shift():undefined
      const flags=await collectFlags(sub,args)
      // --proof-file reads longer output from this session’s scratch folder.
      if(sub==='confirm'&&flags['proof-file']){flags.proof=[flags.proof,await scratchFile(['--file',flags['proof-file']],'confirm <lead-id> --proof-file output.txt --control "…"',16_000)].filter(Boolean).join('\n');delete flags['proof-file']}
      result=await rpc.call(sub,id?{...flags,id}:flags)
    }
    else if(sub==='coverage'){
      // The coverage ledger. With --surface it records (or moves) a row; with no write flags it reads the ledger for this scope.
      const flags=parseFlags(args)
      result=flags.surface!==undefined?await rpc.call('coverage',flags):await rpc.call('coverage',{list:true,outcome:flags.outcome})
    }
    else if(sub==='record')result=await rpc.call('record',{text:await scratchFile(args,'record --file report.json',128_000)})
    else throw new Error('Agent commands: state [--full], resume, context, team, note <'+journalTypes.join('|')+'> --flags (or note <message> for a plain progress note), stage <SCOPE|APP_INTEL|OBSERVE|HYPOTHESIS|INVESTIGATE|VALIDATE|REPORT|PAUSED|BLOCKED> --reason "...", checkpoint --purpose pivot|closure|pause|stage --investigated "..." --verified "..." --rejected "..." --unknown "..." --reason "..." --stop-reason scope_restriction|safety|hypothesis_exhausted|low_value|time_limit|owner_decision, refusal --outcome hard_refusal|mid_run_cancel|degraded_answer|warning_only --task "...", ask/send <id or name> <message>, inbox, map [--file map.md | --text "..."] [--append], lead --title "..." --path "..." [--lines 10-20] --plain "plain-English, non-expert reader" --why "technical" --hypothesis "..." --attack "..." --impact "..." [--id <lead id>] [--file lead.json], confirm <lead-id> --proof "..." --control "..." --severity critical|high|medium|low [--proof-file output.txt] [--file confirm.json], kill <lead-id> --tested "..." --reason "..." (or --title "..." --path "..." instead of the ID) [--file kill.json], coverage --surface "..." --risk "..." --outcome confirmed|ruled_out|proof_gap|needs_follow_up|not_applicable [--evidence "..."] (or coverage [--outcome ...] to read the ledger), record --file report.json. For lead/confirm/kill, --file <name>.json reads a flat JSON object of these same flag names to plain text from this session’s scratch folder — write it with your file-write tool when text has quotes, apostrophes or semicolons that could break a shell command.')
    console.log(JSON.stringify(result,null,2))
  }finally{rpc.close()}
}else{
  async function connect(start:boolean){
    async function attempt(timeout:number){const rpc=new RpcClient(await address(dataDir));try{await rpc.call('ping',{},timeout);return rpc}catch(error){rpc.close();throw error}}
    try{return await attempt(1500)}catch{}
    if(!start)throw new Error('The terminal runtime is not running. Start it with kraflr.')
    const problem=nativeTerminalProblem();if(problem)throw new Error(problem)
    await mkdir(dataDir,{recursive:true,mode:0o700})
    const log=openSync(join(dataDir,'terminal-runtime.log'),'a',0o600)
    try{const child=spawn(process.execPath,[join(root,'bin','kraflr.mjs'),'--core','--data-dir',dataDir],{cwd:root,env:process.env,windowsHide:true,detached:true,stdio:['ignore',log,log]});child.unref()}finally{closeSync(log)}
    for(let i=0;i<120;i++){await delay(100);try{return await attempt(500)}catch{}}
    throw new Error('The runtime could not start. If the old web server owns this data directory, stop it first. See '+join(dataDir,'terminal-runtime.log'))
  }
  if(command==='doctor'){
    const{resolveAgent}=await import('../server/agent-terminals.ts')
    console.log(JSON.stringify({node:process.versions.node,platform:process.platform,interactive:Boolean(process.stdin.isTTY),dataDir,nativeTerminal:nativeTerminalProblem()??'ok',opencode:Boolean(resolveAgent('opencode')),cline:Boolean(resolveAgent('cline')),claude:Boolean(resolveAgent('claude')),terminalParser:existsSync(join(root,'node_modules','@xterm','headless'))},null,2))
  }else{
    if(!['tui','attach','status','panels','stop'].includes(command))throw new Error('Unknown command. Use kraflr --help.')
    const rpc=await connect(command!=='stop'&&command!=='status'&&command!=='attach')
    if(command==='tui'){const{runTui}=await import('./tui.ts');await runTui(rpc)}
    else if(command==='attach'){try{if(!args[0])throw new Error('Use kraflr attach SESSION_ID.');const{attachTerminal}=await import('./attach.ts');await attachTerminal(rpc,args[0])}finally{rpc.close()}}
    else try{
      if(command==='status')console.log(JSON.stringify({runtime:await rpc.call('ping'),agents:await rpc.call('api',{path:'/api/agents/sessions'})},null,2))
      else if(command==='panels'){
        const panels=await rpc.call('api',{path:'/api/panels'})
        if(args.includes('--json'))console.log(JSON.stringify(panels,null,2))
        else{const{panelTable}=await import('./panels.ts');console.log(panelTable(panels,await rpc.call('api',{path:'/api/agents/sessions'})))}
      }
      else if(command==='stop')console.log(JSON.stringify(await rpc.call('stop')))
      else throw new Error('Unknown command. Use kraflr --help.')
    }finally{rpc.close()}
  }
}
