import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,readFile,writeFile,rm,realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,relative,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node-pty'
import { spawnWindowsTerminal } from '../server/windows-terminal.ts'
import { PaneScreen } from '../cli/screen.ts'

// The Verify-in-Docker UI flow was removed in 1.2 — agents do their own verification and record it with `kraflr agent confirm --severity ...`. The TUI test for that flow is gone with the feature.

test('terminal: an agent that hit its usage limit is announced once, and its saved context can be handed to a running teammate',async()=>{
 const base=await realpath(tmpdir()),folder=await mkdtemp(join(base,'kraflr-stop-ui-')),log=join(folder,'calls.jsonl'),script=join(folder,'fixture.ts'),root=resolve(import.meta.dirname,'..'),cols=180,rows=54
 await writeFile(script,`
 import{appendFileSync}from'node:fs'
 import{runTui}from${JSON.stringify(pathToFileURL(join(root,'cli','tui.ts')).href)}
 const log=${JSON.stringify(log)},events=new Set(),panel={id:'panel',name:'Limit QA',scopeVersion:1,scopeHistory:[],type:'source'}
 const parent={id:'parent',panelId:'panel',kind:'cline',mode:'terminal',label:'Parent',parent:true,state:'running',chat:true,scopeVersion:1,startedAt:'now',exitCode:null}
 const worker={id:'worker',panelId:'panel',kind:'opencode',mode:'terminal',label:'Worker',parent:false,state:'running',chat:true,scopeVersion:1,startedAt:'now',exitCode:null}
 let handedOff=false
 const rpc={events,close(){},async call(method,params){
  if(method==='terminal-attach')return parent
  if(method==='watch'){queueMicrotask(()=>{for(const listener of events)listener({event:'pty',id:params.id,packet:'event: snapshot\\ndata: '+JSON.stringify(params.id==='parent'?'Parent pane':'Worker pane')+'\\n\\n'})});return{}}
  if(method==='resize'||method==='input')return{}
  if(method==='handoff'){appendFileSync(log,JSON.stringify(params)+'\\n');handedOff=true;return{to:'Worker',tests:0}}
  if(method!=='api')throw Error('Unexpected action '+method)
  const p=params.path
  if(p==='/api/panels')return[panel]
  if(p==='/api/agents/sessions')return[{...parent,stoppage:{kind:'limit',reason:'Cline hit a usage or rate limit: 5-hour limit reached, resets 3pm',at:'t1'}},worker]
  if(p==='/api/agents/attention')return[]
  if(p==='/api/investigation')return{counts:[]}
  if(p==='/api/panels/panel')return panel
  if(p.endsWith('/research-runs'))return[]
  if(p.includes('/evidence'))return{leads:[],counts:{},more:false}
  throw Error('Unexpected read '+p)
 }}
 await runTui(rpc)
 `)
 const terminal=process.platform==='win32'?spawnWindowsTerminal(process.execPath,[script],{cwd:root,cols,rows,env:process.env,name:'xterm-256color'}):spawn(process.execPath,[script],{cwd:root,cols,rows,env:process.env,name:'xterm-256color'})
 const screen=new PaneScreen(cols,rows,text=>terminal.write(text));let ended=false
 terminal.onData(text=>screen.write(text,()=>{}));terminal.onExit(()=>{ended=true})
 const current=()=>{const b=screen.terminal.buffer.active;return Array.from({length:rows},(_,i)=>b.getLine(b.baseY+i)?.translateToString(true)??'').join('\n')}
 const until=async(text:string)=>{for(let i=0;i<130;i++){if(current().includes(text))return;await delay(80)}throw Error('Missing '+text+'\n'+current())}
 const click=async(label:string)=>{await until(label);const lines=current().split('\n'),y=lines.findIndex(line=>line.includes(label)),x=lines[y]!.indexOf(label)+2;terminal.write(`\x1b[<0;${x+1};${y+1}M\x1b[<0;${x+1};${y+1}m`);await delay(120)}
 try{
  // The pop-up names the agent and the reason and offers the remaining agent; it appears by itself, once.
  await until('Agent stopped');await until('Parent hit its usage limit');await until('5-hour limit reached, resets 3pm');await until('Hand saved context to Worker')
  assert.doesNotMatch(current(),/\[ [A-Za-z]/)
  await click('Hand saved context to Worker');await until('Saved context from Parent is going to Worker')
  const calls=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));assert.deepEqual(calls,[{panel:'panel',from:'parent',to:'worker'}])
  await delay(1800);assert.doesNotMatch(current(),/Agent stopped/,'the same stoppage is not announced twice')
  await click('Detach');for(let i=0;i<70&&!ended;i++)await delay(60);assert.equal(ended,true)
 }finally{if(!ended)terminal.kill();screen.dispose();assert.match(relative(base,folder),/^kraflr-stop-ui-[^\\/]+$/);await rm(folder,{recursive:true,force:true})}
})
