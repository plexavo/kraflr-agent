import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageVersion } from './maintenance.ts'
import { homedir } from 'node:os'
import type { RpcClient } from './ipc.ts'
import { InputDecoder, type Key } from './input.ts'
import { Frame, PaneScreen, terminalBackground, colors as c, clean, toneColor, type Hit, type Rect, type Tone } from './screen.ts'
import { emptyScope, accessLabels, researchLabels, scopeFields, type Panel, type PanelDetail, type ScopeInput } from '../shared/research.ts'
import { parseWebTargets } from '../shared/web-scope.ts'
import { burpHint } from '../shared/burp.ts'
import { kickoffPrompt, huntDepths, type HuntDepth } from '../shared/kickoff-prompt.ts'
import { agentDetails, type AgentTerminalInfo } from '../shared/agent-terminal.ts'
import { agentKilled, closureRequest, confirmationNote, findingSeverity, severities, severityLabels, type EvidenceLead, type EvidenceTag, type Severity } from '../shared/evidence.ts'
import { journalLabels, journalSummary, journalTypes, proofLevelLabels, proofLevels, type JournalRecord, type JournalType } from '../shared/journal.ts'
import { coverageOutcomes, coverageOutcomeLabels, coverageSummaryLine, openCoverageOutcomes, type CoverageOutcome, type CoverageRow } from '../shared/coverage.ts'
import { stageLabels, stages, type StageRecord } from '../shared/investigation.ts'
import { refusalOutcomeLabels, type ModelEvent, type RefusalRate } from '../shared/model-events.ts'
import { acquisitionRules, agentClones, historyRules } from '../shared/source-acquisition.ts'
import { activity, activityGlyph, activityLabels, activityTone, assignedWork, visibleAttention, visibleLimit, orbit, kraflrAscii } from './activity.ts'
import { TerminalInput, type TerminalInputEvent } from './terminal-input.ts'
import type { AgentAttention } from '../shared/agent-terminal.ts'

type Choice={label:string;run:()=>void|Promise<void>;tone?:Tone}
type Menu={title:string;lines:string[];choices:Choice[];selected:number;scroll:number;banner?:{text:string;tone:Tone}}
type Field={label:string;value:string;options?:string[];cursor?:number;onChange?:()=>void}
type Form={title:string;fields:Field[];selected:number;submit:(values:string[])=>Promise<void>}
type Pane={screen:PaneScreen;panel:string;cols:number;rows:number;scroll:number;lastOutput:number;owned:boolean;attaching:boolean;error:string;queue:{text:string;generated:boolean}[];sending:boolean}
/** Left-side tabs for the selected panel. The agent-pane view is the implicit default when no tab is active; clicking an active tab deselects it to go back to the agents. */
const tabs=['Findings','Journal','Scope','Agent controls','Record','Tools','Skills'] as const
type TabName=typeof tabs[number]
interface SkillSummary{id:string;name:string;description:string}
interface StageState{current:StageRecord;history:StageRecord[]}
interface JournalPage{records:JournalRecord[];more:boolean;counts:Record<JournalType,number>&{total:number}}
/** The three security-evidence tags shown in the unified Findings tab. General evidence stays in Research record. */
const findingTags: EvidenceTag[]=['lead','killed_lead','finding']
const tagLabels:Record<EvidenceTag,string>={general:'General',lead:'Lead',killed_lead:'Killed',finding:'Confirmed Finding'}
const tagGlyph:Record<EvidenceTag,string>={general:'·',lead:'○',killed_lead:'✕',finding:'✓'}
/** Red for killed, gold/yellow for open lead, green for confirmed finding; general falls through to ink. */
const tagColor=(tag:EvidenceTag)=>tag==='killed_lead'?c.red:tag==='finding'?c.green:tag==='lead'?c.gold:c.ink
const scopeInput=(scope?:Partial<ScopeInput>)=>Object.fromEntries(Object.entries(emptyScope).map(([key,value])=>[key,scope?.[key as keyof ScopeInput]??value])) as ScopeInput
type View=TabName|'Agents'|'Investigation'
/** A glyph per record type, so a long journal can be skimmed by shape rather than read. */
/** One short word per kind, singular and plural, for the legend above the journal where the full labels do not fit. */
const journalShort=(type:JournalType,count:number)=>{
  const words:Record<JournalType,[string,string]>={application_profile:['profile','profiles'],observation:['observation','observations'],
    anomaly:['anomaly','anomalies'],opportunity:['opportunity','opportunities'],hypothesis:['hypothesis','hypotheses'],
    experiment:['experiment','experiments'],checkpoint:['checkpoint','checkpoints'],review:['review','reviews'],proof_gap:['proof gap','proof gaps'],history_review:['history review','history reviews']}
  const pair=words[type];return pair?pair[count===1?0:1]:type
}
const journalGlyph=(type:JournalType)=>({application_profile:'▣',observation:'·',anomaly:'?',opportunity:'+',hypothesis:'△',experiment:'→',checkpoint:'■',review:'⟲',proof_gap:'◇',history_review:'↺'})[type]??'·'
/** How long ago, in the roughest terms that are still useful. */
const ago=(at:string)=>{const ms=Date.now()-Date.parse(at);if(!Number.isFinite(ms))return ''
  const minutes=Math.round(ms/60_000);if(minutes<1)return 'just now';if(minutes<60)return minutes+'m ago'
  const hours=Math.round(minutes/60);if(hours<36)return hours+'h ago';return Math.round(hours/24)+'d ago'}
/** The day a record was written, as a heading: Today, Yesterday, or a plain date. */
const dayLabel=(at:string)=>{const when=new Date(at);if(Number.isNaN(when.getTime()))return 'Undated'
  const midnight=new Date();midnight.setHours(0,0,0,0)
  const days=Math.floor((midnight.getTime()-new Date(when).setHours(0,0,0,0))/86_400_000)
  if(days<=0)return 'Today';if(days===1)return 'Yesterday'
  return when.toLocaleDateString(undefined,{weekday:'short',day:'numeric',month:'short'})}
/** Clock time only, since the day is already the heading above it. */
const clockTime=(at:string)=>{const when=new Date(at);return Number.isNaN(when.getTime())?''
  :String(when.getHours()).padStart(2,'0')+':'+String(when.getMinutes()).padStart(2,'0')}
const wrap=(text:string,width:number)=>{const result:string[]=[];for(const line of text.split('\n')){let rest=clean(line);while(rest.length>width){let cut=rest.lastIndexOf(' ',width);if(cut<width/2)cut=width;result.push(rest.slice(0,cut));rest=rest.slice(cut).trimStart()}result.push(rest)}return result}

export async function runTui(rpc:RpcClient) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Open Kraflr in an interactive terminal, or use `kraflr status`.')
  // Read once; a failure here is never a reason not to open the workspace.
  const kraflrVersion=await packageVersion(dirname(dirname(fileURLToPath(import.meta.url)))).catch(()=>'')
  let panels:Panel[]=[],panel:PanelDetail|undefined,sessions:AgentTerminalInfo[]=[],runs:any[]=[],evidence:any,investigation:any
  let selectedPanel='',view:View='Investigation',listIndex=0,paneIndex=0,busy=0,notice='',noticeTone:Tone='info',noticeUntil=0,menu:Menu|undefined,form:Form|undefined
  let hits:Hit[]=[],ended=false,dirty=true,drawing=false,refreshing=false,evidenceOffset=0
  let focus=-1,requests:AgentAttention[]=[],formError='',previousFrame:Frame|undefined
  let nativeInput=false,nativePointer='',regions:{agent:AgentTerminalInfo;rect:Rect;index:number}[]=[]
  let paintTimer:ReturnType<typeof setTimeout>|undefined
  const screens=new Map<string,Pane>()
  // Stoppages the researcher has already been told about, so a limit pop-up appears once per stoppage instead of on every refresh.
  const toldAboutStop=new Set<string>()
  // The selected panel's totals per category, for the sidebar and to announce a new Finding.
  let counts:Record<EvidenceTag,number>|undefined
  // The investigation's stage and its research journal, for the header and the Journal tab.
  let stage:StageState|undefined,journal:JournalPage|undefined,journalOffset=0
  // OpenCode sends no prompt hook, so a line the researcher submitted in its pane is remembered here.
  const typedPrompt=new Set<string>(),typedLine=new Map<string,string>()
  const decoder=new InputDecoder()
  let hostBackground:string|undefined,waitingForBackground=true,backgroundReceived=()=>{}
  // Skills list cached while the Skills tab is open; refreshed each time it opens so new files land without a restart.
  let skills:SkillSummary[]=[]
  // Copy-text mode: temporarily turns Kraflr's mouse tracking off so the terminal's own text selection and copy shortcut work inside an agent pane. Any keystroke resumes.
  let copyMode=false
  function enterCopyMode(){if(copyMode)return;copyMode=true;nativeInput=false;menu=undefined;form=undefined;process.stdout.write('\x1b[?1000l\x1b[?1006l');alert('Copy text: click and drag in a pane to select, then your terminal\'s own copy shortcut (Ctrl+Shift+C on Linux and Windows Terminal, Cmd+C on macOS). Press any key (or Ctrl+\\ again) to resume.','info');mark()}
  function exitCopyMode(){if(!copyMode)return;copyMode=false;process.stdout.write('\x1b[?1000h\x1b[?1006h');alert('Copy text mode ended; mouse is live again.','info');mark()}
  const backgroundReady=new Promise<void>(resolve=>{backgroundReceived=resolve})
  const help=()=>show('Using Kraflr',[
    'Click buttons and tabs, or move between controls with Tab and select with Enter.',
    'New panel asks what type of security research this is. Open-source code review asks for the repository. Web application testing asks for the authorized targets and the rules of engagement (written here, a link, or a text file). Kickoff prompt sends the Parent a research prompt built from the scope, as it is or with your additions. The button leaves once the Parent has started working.',
    'Create sessions to add independent terminal panes inside this workspace. No empty slots are reserved.',
    'Click inside a pane to type. Escape, Ctrl+C and Tab go to that CLI. Click the sidebar, a tab or Workspace controls to return to navigation.',
    'Type work requests in the Parent terminal. A Child works only on what the Parent or you send it.',
    'The Findings tab holds every lead an agent found: open leads (yellow ○), confirmed Findings (green ✓, with severity) and the ones that were ruled out (red ✕). Click one for Accept, Challenge or Rule out. An agent moves a lead to Findings itself when it has reproduced it with a control case and chosen a severity; the Finding says so, and you can move it back. Research record retains full replies and General evidence.',
    'Verifying a lead is up to the agents: they check it however they judge best and record the result themselves with confirm or kill. If a lead sits unchecked, open it and choose Verify to remind an agent; that only sends "verify this lead", nothing else.',
    'Colors: red is an error or a stopped agent, yellow is work in progress, green is a pass or a healthy agent. If an agent hits its usage limit a pop-up offers to hand its saved context to another agent.',
    'A pulsing diamond means review an approval. A question mark means the agent needs an answer. Click the agent to review; indicators never approve a request.',
    'Copy text from an agent pane: click Select, or press Ctrl+\\ from anywhere, to pause Kraflr\'s mouse tracking, drag in the pane, use your terminal\'s own copy shortcut, then press any key to resume.',
    'Detach leaves your agents running. kraflr stop explicitly stops the runtime.',
  ])
  let escapeTimer:ReturnType<typeof setTimeout>|undefined
  const api=<T=any>(path:string,method='GET',body?:unknown)=>rpc.call('api',{path,method,body}) as Promise<T>
  const mark=()=>{dirty=true;if(!paintTimer&&!ended)paintTimer=setTimeout(()=>{paintTimer=undefined;render()},12)}
  const alert=(text:string,tone:Tone='info')=>{notice=clean(text);noticeTone=tone;noticeUntil=Date.now()+16_000;mark()}
  async function action(fn:()=>Promise<void>,onError?:(message:string)=>void){busy++;mark();try{await fn()}catch(error){const message=error instanceof Error?error.message:'Action failed.';alert(message,'error');if(onError)onError(message);else if(form)formError=message;else show('Action needs attention',[message],selectedPanel?[{label:'Edit scope',run:()=>scopeForm(true)}]:[])}finally{busy--;mark()}}
  const visible=()=>sessions.filter(item=>item.panelId===selectedPanel&&item.state==='running').slice(0,4)
  const chosen=()=>visible()[paneIndex]
  const parent=()=>sessions.find(item=>item.panelId===selectedPanel&&item.parent&&item.state==='running')
  function show(title:string,lines:string[],choices:Choice[]=[],banner?:Menu['banner']){nativeInput=false;menu={title,lines,choices:selectedChoices(choices),selected:0,scroll:0,banner};form=undefined;mark()}
  function selectedChoices(choices:Choice[]){return [...choices,{label:'Back',run:()=>{menu=undefined;mark()}}]}
  function fields(title:string,items:Field[],submit:(values:string[])=>Promise<void>){nativeInput=false;menu=undefined;formError='';form={title,fields:items.map(item=>({...item,cursor:item.value.length})),selected:0,submit};mark()}
  function select(id:string){nativeInput=false;selectedPanel=id;panel=undefined;counts=undefined;view='Agents';listIndex=0;evidenceOffset=0;evidence=undefined;paneIndex=0;void refresh();mark()}
  async function refresh(){if(refreshing||ended)return;refreshing=true;try{
    const loaded=await Promise.allSettled([api<Panel[]>('/api/panels'),api<AgentTerminalInfo[]>('/api/agents/sessions'),api('/api/investigation'),api<AgentAttention[]>('/api/agents/attention')])
    if(loaded[0].status==='fulfilled')panels=loaded[0].value
    if(loaded[1].status==='fulfilled'){sessions=loaded[1].value;noteScreenLimits()}
    if(loaded[2].status==='fulfilled')investigation=loaded[2].value
    if(loaded[3].status==='fulfilled')requests=loaded[3].value
    for(const[id,pane]of screens)if(!sessions.some(item=>item.id===id&&item.state==='running')){pane.screen.dispose();screens.delete(id)}
    if(selectedPanel){const id=selectedPanel
      // Findings is the unified tab: fetch every non-general tag together. Other views do not need an evidence list.
      const evidenceUrl=view==='Findings'?`/api/panels/${id}/evidence?offset=${evidenceOffset}`:undefined
      const details=await Promise.allSettled([api<PanelDetail>(`/api/panels/${id}`),api<any[]>(`/api/panels/${id}/research-runs`),evidenceUrl?api(evidenceUrl):Promise.resolve(undefined),
        rpc.call('stage',{panel:id}),view==='Journal'?rpc.call('journal',{panel:id,offset:journalOffset}):Promise.resolve(undefined)])
      if(id===selectedPanel){if(details[0].status==='fulfilled')panel=details[0].value;if(details[1].status==='fulfilled')runs=details[1].value
        if(details[2].status==='fulfilled'&&details[2].value){const page=details[2].value as {leads:any[];more:boolean;counts?:Record<EvidenceTag,number>}
          const latest=page.counts
          if(latest){if(counts&&latest.finding>counts.finding)alert('A new Finding was saved. Open Findings to review it.','pass');counts=latest}
          if(view==='Findings')evidence={...page,leads:page.leads.filter((lead)=>lead.tag!=='general')}}
        if(details[3].status==='fulfilled')stage=details[3].value as StageState
        if(details[4].status==='fulfilled'&&details[4].value)journal=details[4].value as JournalPage}
    }
    for(const session of sessions.filter(item=>item.state==='running'))if(!screens.has(session.id)){
      const screen=new PaneScreen(80,24,text=>{if(screens.get(session.id)?.owned)sendNative(session,text,true)})
      screens.set(session.id,{screen,panel:session.panelId,cols:80,rows:24,scroll:0,lastOutput:0,owned:false,attaching:false,error:'',queue:[],sending:false})
      const size=await rpc.call('watch',{id:session.id}).catch(error=>{screens.get(session.id)!.error=error.message;return undefined})
      if(size?.cols&&size?.rows){const pane=screens.get(session.id)!;pane.cols=size.cols;pane.rows=size.rows;pane.screen.resize(size.cols,size.rows)}
    }
    checkStoppage()
    mark()
  }catch(error){alert(error instanceof Error?error.message:'Runtime unavailable.')}finally{refreshing=false}}
  rpc.events.add(event=>{if(event.event==='terminal-end'){const pane=screens.get(event.id);if(pane&&sessions.some(item=>item.id===event.id&&item.state==='running')){pane.owned=false;pane.error='Pane stream disconnected. Select Retry pane to reconnect.';mark()}return}if(event.event==='terminal-size'){const pane=screens.get(event.id);if(pane){pane.cols=event.cols;pane.rows=event.rows;pane.screen.resize(event.cols,event.rows)}return}if(event.event!=='pty')return;const pane=screens.get(event.id);if(!pane)return;for(const part of String(event.packet).split('\n\n')){
    const name=/^event: (.+)$/m.exec(part)?.[1],json=/^data: (.*)$/m.exec(part)?.[1];if(!json)continue
    try{const value=JSON.parse(json);if(name==='output'||name==='snapshot'){pane.lastOutput=Date.now();pane.screen.write(value,mark)}else if(name==='state'){sessions=sessions.map(item=>item.id===event.id?value:item);mark()}}catch{alert('A terminal stream was interrupted; reconnect the client.')}
  }})
  function panelChooser(){show('Research panels',['Each panel owns its scope, agent sessions and evidence. Create up to four agents across your workspace.'],panels.map(item=>{const active=sessions.filter(agent=>agent.panelId===item.id&&agent.chat&&agent.state==='running').length
    return{label:`${active?'●':'○'} ${item.name} · ${active?`${active} agent${active===1?'':'s'} active`:'Idle'}`,tone:(active?'progress':'info') as Tone,run:()=>{menu=undefined;select(item.id)}}}))}
  const typeLabel='Type of security research',roeSourceLabel='Rules of engagement source',roeSources=['Write them here','Link to them','Choose a file']
  const roeValueLabel:Record<string,string>={'Write them here':'Rules of engagement (up to 8000 characters; use a file for longer)','Link to them':'Rules of engagement link (https://…)','Choose a file':'Rules of engagement file (absolute path to a text file)'}
  const webAccess=['Read-only testing (no state changes)','State-changing tests allowed']
  /** The fields for one type of research. Switching the type or how the rules are given rebuilds them and keeps what was already typed. */
  function scopeFormFields(edit:boolean,type:'source'|'web',roe:string,old:Map<string,string>,scope?:PanelDetail['scopeHistory'][number]):Field[]{
    const v=(label:string,fallback:string)=>old.get(label)??fallback
    // A choice typed for the other type of research is only kept if this type offers it; otherwise it falls back to its default.
    const choice=(label:string,options:string[],fallback:string)=>{const kept=old.get(label);return kept!==undefined&&options.includes(kept)?kept:fallback}
    const reshape=()=>reshapeScopeForm(edit,scope)
    const head:Field[]=[...(edit?[]:[{label:typeLabel,value:researchLabels[type],options:[researchLabels.source,researchLabels.web],onChange:reshape},{label:'Research panel name',value:v('Research panel name','')}]),{label:'Target name',value:v('Target name',scope?.targetName??'')}]
    const workspace:Field={label:'Workspace folder (absolute path; created if needed)',value:v('Workspace folder (absolute path; created if needed)',scope?.workspacePath??'')}
    const restrictions:Field={label:'Restrictions',value:v('Restrictions',scope?.restrictions??'')}
    if(type==='source')return[...head,{label:'Official repository URL or local Git clone',value:v('Official repository URL or local Git clone',scope?.repository??'')},workspace,{label:'Repository discovery note (when URL is unknown)',value:v('Repository discovery note (when URL is unknown)',scope?.repositoryDiscovery??'')},
      {label:'Access',value:choice('Access',['Read only','Read and write'],scope?.accessMode==='read_write'?'Read and write':'Read only'),options:['Read only','Read and write']},restrictions]
    return[...head,{label:'Authorized targets (domains or URLs, separated by commas)',value:v('Authorized targets (domains or URLs, separated by commas)',(scope?.webTargets??'').split(/[\n,;]+/).map(item=>item.trim()).filter(Boolean).join(', '))},
      {label:roeSourceLabel,value:choice(roeSourceLabel,roeSources,roe),options:roeSources,onChange:reshape},
      {label:roeValueLabel[roe]!,value:v(roeValueLabel[roe]!,roe==='Link to them'||roe==='Choose a file'?scope?.roeReference??'':scope?.notes??'')},
      workspace,{label:'Access',value:choice('Access',webAccess,scope?.accessMode==='read_write'?webAccess[1]!:webAccess[0]!),options:webAccess},restrictions]
  }
  function reshapeScopeForm(edit:boolean,scope?:PanelDetail['scopeHistory'][number]){
    if(!form)return
    const old=new Map(form.fields.map(item=>[item.label,item.value] as [string,string]))
    const type=edit?panel!.type:old.get(typeLabel)===researchLabels.web?'web':'source',selected=form.fields[form.selected]?.label
    form.fields=scopeFormFields(edit,type,old.get(roeSourceLabel)??roeSources[0]!,old,scope).map(item=>({...item,cursor:item.value.length}))
    form.selected=Math.max(0,form.fields.findIndex(item=>item.label===selected));mark()
  }
  /** A leading ~ is the researcher's home folder, as in a shell. */
  const expandHome=(path:string)=>path==='~'?homedir():/^~[\\/]/.test(path)?join(homedir(),path.slice(2)):path
  function scopeForm(edit=false){const scope=edit?panel?.scopeHistory[0]:undefined,type=edit?panel!.type:'source'
    const reference=scope?.roeReference.trim()??'',roe=!reference?roeSources[0]!:/^https?:\/\//i.test(reference)?roeSources[1]!:roeSources[2]!
    fields(edit?'Edit research scope':'New research panel',scopeFormFields(edit,type,roe,new Map(),scope),async values=>{
      const by=new Map(form!.fields.map((item,index)=>[item.label,values[index]!] as [string,string])),get=(label:string)=>(by.get(label)??'').trim()
      const kind:'source'|'web'=edit?panel!.type:get(typeLabel)===researchLabels.web?'web':'source'
      const name=edit?panel!.name:get('Research panel name'),target=get('Target name'),typed=get('Workspace folder (absolute path; created if needed)'),workspace=expandHome(typed)
      if(!name)throw new Error('Enter a name for the research panel.')
      if(!target)throw new Error('Enter the target name.')
      if(!typed)throw new Error('Enter the workspace folder where agents keep their files.')
      if(!isAbsolute(workspace))throw new Error(`The workspace folder must be an absolute path such as ${join(homedir(),'research')}; “${typed}” is not.`)
      let payload:Partial<ScopeInput>
      if(kind==='source'){
        const repo=get('Official repository URL or local Git clone'),discovery=get('Repository discovery note (when URL is unknown)')
        if(!repo&&!discovery)throw new Error('Provide a repository or a discovery note.')
        payload={repository:repo,repositoryMode:repo?'known':'discover',repositoryDiscovery:discovery,revision:repo?(repo===scope?.repository?scope.revision:'HEAD'):'',accessMode:get('Access')==='Read and write'?'read_write':'read_only'}
      }else{
        const {targets,invalid}=parseWebTargets(by.get('Authorized targets (domains or URLs, separated by commas)')??'')
        if(!targets.length)throw new Error('Enter at least one authorized target: a domain such as app.example.com, a wildcard such as *.example.com, or a URL.')
        if(invalid.length)throw new Error('These are not valid hosts or URLs: '+invalid.slice(0,3).join(', ')+'.')
        const how=get(roeSourceLabel),given=get(roeValueLabel[how]!)
        if(!given)throw new Error(how==='Write them here'?'Write the rules of engagement, or link to them, or choose a file.':how==='Link to them'?'Enter the link to the rules of engagement.':'Enter the path of the rules of engagement file.')
        let notes='',roeReference=''
        if(how==='Write them here')notes=given
        else if(how==='Link to them'){if(!/^https?:\/\/\S+$/i.test(given))throw new Error('The rules of engagement link must start with http:// or https://.');roeReference=given}
        else{
          const path=expandHome(given)
          if(!isAbsolute(path))throw new Error('Enter the absolute path of the rules of engagement file.')
          // The file is read now and saved with the scope, so every agent gets the same text the researcher chose.
          const bytes=await readFile(path).catch(()=>{throw new Error('That rules of engagement file could not be read.')})
          if(bytes.length>200_000||bytes.includes(0))throw new Error('Choose a plain text file of at most 200 KB for the rules of engagement.')
          notes=bytes.toString('utf8').trim();roeReference=path
          if(!notes)throw new Error('That file is empty.')
          if(notes.length>scopeFields.notes)throw new Error(`That file is longer than ${scopeFields.notes} characters. Link to it instead, or shorten it.`)
        }
        payload={repository:'',repositoryMode:'known',repositoryDiscovery:'',revision:'',webTargets:targets.map(item=>item.text).join('\n'),notes,roeReference,accessMode:get('Access')===webAccess[1]?'read_write':'read_only'}
      }
      await rpc.call('mkdir',{path:workspace})
      const item=edit?panel!:await api<Panel>('/api/panels','POST',{name,type:kind})
      await api(`/api/panels/${item.id}/scope`,'PUT',{expectedVersion:item.scopeVersion,scope:{...scopeInput(scope),targetName:target,workspacePath:workspace,restrictions:get('Restrictions'),...payload}})
      form=undefined;select(item.id);alert(kind==='web'?'Scope saved. Agents are told the authorized targets and the rules of engagement before they test anything.':'Scope saved. Exact source version is recorded automatically before research.')
    })
  }
  function addAgent(){if(!panel?.scopeVersion){alert('Create and save a research scope first.');return}if(sessions.filter(item=>item.state==='running'||item.state==='stopping').length>=4){alert('Four agents are active. Stop one before adding another.');return}
    fields('Start a native agent',[{label:'Agent',value:'OpenCode',options:['OpenCode','Cline','Claude Code']},{label:'Session name',value:''},{label:'Role (one parent per research panel)',value:parent()?'Child':'Parent',options:['Parent','Child']}],async values=>{
      const launched=await api<AgentTerminalInfo>(`/api/panels/${selectedPanel}/terminal`,'POST',{kind:values[0]==='Cline'?'cline':values[0]==='Claude Code'?'claude':'opencode',mode:'terminal',label:values[1],role:values[2]==='Parent'?'parent':'child',cols:80,rows:24,prepareRepository:panel?.type==='source'})
      form=undefined;view='Agents';await refresh();paneIndex=Math.max(0,visible().findIndex(item=>item.id===launched.id));await openAgent(launched)
      // Nothing opens over the new pane; the prompt built from the scope waits behind the Kickoff prompt button.
      if(values[2]==='Parent'&&!researchStarted())alert('Parent started. Select Kickoff prompt when you are ready, or type your own request in its pane.')
      mark()
    })
  }
  /** True once the Parent has been given work, by the researcher's own prompt or the kickoff; the Kickoff prompt button is no longer offered then. */
  function researchStarted(){const lead=parent();return Boolean(lead&&(lead.prompted||lead.activity==='working'||typedPrompt.has(lead.id)||runs.some(run=>run.parentId===lead.id&&run.scopeVersion===panel?.scopeVersion&&run.status!=='failed')))}
  /** Sends the prepared prompt to the Parent as the research objective, the same way a typed objective is delivered. */
  const sendKickoff=(text:string)=>confirmModel(()=>void action(async()=>{
    await api(`/api/panels/${selectedPanel}/research-runs`,'POST',{id:randomUUID(),objective:text,prepareRepository:panel?.type==='source'})
    menu=undefined;form=undefined;view='Agents';const agent=parent();if(agent)await openAgent(agent)
    alert('Research started. The Parent works on its own and records leads as it finds them.','progress')
  }))
  function offerKickoff(depth:HuntDepth='standard'){
    if(!panel?.scopeVersion)return
    const prompt=kickoffPrompt(panel,depth),depthLabel=huntDepths.find(item=>item.value===depth)!.label
    show(`Start the research · ${depthLabel} hunt`,['Kraflr built this prompt from your saved scope at this hunt depth. It goes to the Parent as the research objective.','',prompt],[
      {label:'Send to Parent',run:()=>sendKickoff(prompt)},
      {label:'Add an instruction, then send',run:()=>fields('Add to the prompt',[{label:'Extra instruction (optional)',value:''}],async values=>{form=undefined;const extra=values[0]!.trim();await sendKickoff(extra?prompt+'\n\nAdditional instruction from the researcher: '+extra:prompt)})},
      {label:'Change hunt depth',run:()=>chooseHuntDepth()},
    ])
  }
  /** Strix-style presets: how thoroughly the Parent hunts and how freely it delegates to a Child. Only the prompt changes; nothing is enforced beyond what it asks the agent to do. */
  function chooseHuntDepth(){
    show('Hunt depth',['How thoroughly to hunt, and how freely to delegate to a Child. This only shapes the research prompt; Kraflr does not enforce it.'],huntDepths.map(item=>({label:`${item.label} — ${item.description}`,run:()=>offerKickoff(item.value)})))
  }
  function savedSessions(){show('Saved agents',['Restarted native processes resume their supported conversation IDs; the original process is not revived.'],sessions.filter(item=>item.panelId===selectedPanel&&item.state!=='running').map(item=>({label:`${item.label} · ${item.kind}`,run:()=>action(async()=>{
    const resumed=await api<AgentTerminalInfo>(`/api/panels/${selectedPanel}/terminal/${item.id}/resume`,'POST',{cols:100,rows:30});menu=undefined;await refresh();await openAgent(resumed)
  })})))}
  /** A starting agent is not ready for a message yet. Give it a short while on its own before asking the researcher to look at the pane. */
  async function waitForParent(){for(let i=0;i<40;i++){const p=parent();if(!p||p.kind==='opencode'||p.promptReady!==false)return;if(i===0)alert('Waiting for '+agentDetails[p.kind].name+' to be ready for the prompt…','progress');await new Promise(done=>setTimeout(done,700));sessions=await api<AgentTerminalInfo[]>('/api/agents/sessions')}}
  async function confirmModel(next:()=>void){sessions=await api<AgentTerminalInfo[]>('/api/agents/sessions');if(!parent())throw new Error('Start or reopen a parent agent in this panel first.');await waitForParent();const p=parent();if(!p)throw new Error('Start or reopen a parent agent in this panel first.')
    if(p.kind!=='opencode'&&p.promptReady===false){const name=agentDetails[p.kind].name;show('Check the parent’s native prompt',['Finish any active turn or permission request, close local menus and clear any unsent draft in this '+name+' pane. '+name+' has not reported an idle turn since its last keyboard interaction.'+(p.readinessReason?' Current state: '+p.readinessReason+'.':'')],[{label:'I checked: prompt is clear; continue',run:()=>action(async()=>{await rpc.call('ready',{id:p.id});menu=undefined;next()})}]);return}
    if(!p.modelSelectionRequired){next();return}
    await modelPicker(p,next)
  }
  async function modelPicker(agent:AgentTerminalInfo,next:()=>void=()=>{}){
    if(agent.kind!=='opencode'){const name=agentDetails[agent.kind].name;show('Native '+name+' model',['Open the agent terminal and use /model. '+name+' applies the selection directly to its own session.']);return}
    const catalog=await api(`/api/panels/${agent.panelId}/terminal/${agent.id}/models`)
    show(`Choose model · ${agent.label}`,['Select and confirm this session’s actual model. Provider billing and quotas belong to the CLI account.'],catalog.choices.map((choice:any)=>({label:choice.name,run:()=>action(async()=>{await api(`/api/panels/${agent.panelId}/terminal/${agent.id}/models`,'PUT',{id:choice.id});menu=undefined;await refresh();next()})})))
  }
  function leadActions(){const item=evidence?.leads?.[listIndex];if(!item)return;void action(async()=>showLeadDetail(await api<EvidenceLead>(`/api/panels/${selectedPanel}/evidence/${encodeURIComponent(item.id)}`)))}
  function showLeadDetail(lead:EvidenceLead){
    const confirmed=lead.tag==='finding'&&Boolean(confirmationNote(lead.reviews))
    const severity=findingSeverity(lead.reviews)
    const review=(tag:'lead'|'killed_lead',title:string,label:string,done:string)=>fields(title,[{label,value:''}],async values=>{
      if(!values[0]!.trim())throw new Error('Record the reason.')
      await api(`/api/panels/${selectedPanel}/evidence/${encodeURIComponent(lead.id)}`,'PUT',{expectedVersion:lead.reviews[0]?.version??0,status:tag==='lead'?'open':'closed',tag,note:values[0]!.trim(),nextAction:''});form=undefined;await refresh();alert(done)
    })
    const agentRuledOut=lead.tag==='killed_lead'&&Boolean(lead.reviews[0]?.note.startsWith(agentKilled))
    // An agent has asked to close this lead and written the checkpoint behind it. The lead is still open; the decision is the researcher's.
    const pending=closureRequest(lead,lead.reviews)
    const hint=pending?'An agent has asked to close this lead and recorded what it tried. Read its account below, then approve the closure or send it back with what you want done. The lead stays open until you decide.'
      :lead.tag==='finding'?(confirmed?'An agent confirmed this itself. Check its proof below; if it does not hold up, move it back to Leads.':''):lead.tag==='lead'?'An agent moves this to Findings once it has proven it. You can also accept it with your own evidence, challenge it, or rule it out.':agentRuledOut?'An agent ruled this out itself. Check what it tested below; if that does not hold up, reopen it.':''
    const decide=(decision:'approve'|'reject')=>fields(decision==='approve'?'Approve this closure':'Send this lead back',
      [{label:decision==='approve'?'Anything to add (optional)':'What do you want done before it can be closed?',value:''}],async values=>{
        if(decision==='reject'&&!values[0]!.trim())throw new Error('Say what you want done, so the agent has something to act on.')
        await rpc.call('closure',{panel:selectedPanel,leadId:lead.id,decision,note:values[0]!.trim()})
        form=undefined;menu=undefined;await refresh()
        alert(decision==='approve'?'Closed, with the agent’s account kept on it.':'Sent back; the lead stays open with your instruction on it.',decision==='approve'?'info':'progress')
      })
    const severityLabel=lead.tag==='finding'?' · Severity: '+(severity?severityLabels[severity]:'not set'):''
    // Plain English on top (what might be wrong for a non-expert reader), a divider, then the technical write-up.
    const plain=(lead.plainExplanation??'').trim(),divider='─'.repeat(10)+' Technical '+'─'.repeat(10)
    const body=plain?[plain,'',divider,'',lead.explanation]:[lead.explanation]
    show(lead.title,[`${tagGlyph[lead.tag]} ${tagLabels[lead.tag]}${severityLabel}`,`Source: ${lead.path}:${lead.startLine}–${lead.endLine}`,'',...body,...(lead.reviews[0]?.note?['','Latest note: '+lead.reviews[0].note]:[]),...(hint?['',hint]:[])],[
      ...(pending?[{label:'Approve the closure',run:()=>decide('approve')},{label:'Send it back with what you want done',run:()=>decide('reject')}]:[]),
      ...(lead.tag==='lead'?[{label:'Verify',run:()=>verifyLead(lead)},{label:'Accept as a Finding',run:()=>fields('Accept this Finding',[{label:'Evidence, and how it was confirmed',value:''},{label:'Severity',value:severityLabels.medium,options:severities.map(item=>severityLabels[item])}],async values=>{
        if(!values[0]!.trim())throw new Error('Record the evidence and how it was confirmed.')
        const picked=severities.find(item=>severityLabels[item]===values[1]) as Severity|undefined
        if(!picked)throw new Error('Pick a severity.')
        await api(`/api/panels/${selectedPanel}/evidence/${encodeURIComponent(lead.id)}`,'PUT',{expectedVersion:lead.reviews[0]?.version??0,status:'open',tag:'finding',severity:picked,note:values[0]!.trim(),nextAction:''})
        form=undefined;await refresh();alert('Saved as a '+severityLabels[picked]+' Finding with your evidence note.','pass');offerVariants(lead)
      })},{label:'Challenge this lead (about 5 min)',run:()=>offerChallenge(lead)},{label:'Rule out this lead',run:()=>review('killed_lead','Kill this lead','Why is this ruled out?','Lead closed with its reason; history retained.')}]:[]),
      ...(lead.tag==='finding'?[{label:'Hunt variants of this Finding',run:()=>offerVariants(lead)},
        {label:'Not valid · move back to Leads',run:()=>review('lead','Move back to Leads','Why is this not a Finding?','Moved back to Leads with your reason; only you can accept it again.')}]:[]),
      ...(lead.tag==='killed_lead'?[{label:'Reopen · move back to Leads',run:()=>review('lead','Reopen this lead','Why reopen it?','Moved back to Leads with your reason; only you can accept or rule it out now.')}]:[]),
    ])
  }
  /**
   * Where the investigation stands. Moving back is ordinary; the endings are the researcher's alone, and Kraflr asks for a
   * checkpoint behind one so an investigation is never quietly declared finished.
   */
  const stageForm=()=>fields('Set the stage',[
    {label:'Stage',value:stage?stageLabels[stage.current.stage]:stageLabels.SCOPE,options:stages.map(name=>stageLabels[name])},
    {label:'Why (kept with the record)',value:''}],async values=>{
      const picked=stages.find(name=>stageLabels[name]===values[0])
      if(!picked)throw new Error('Pick a stage.')
      if(!values[1]!.trim())throw new Error('Say why; it is what makes the stage history readable later.')
      await rpc.call('stage',{panel:selectedPanel,stage:picked,reason:values[1]!.trim()})
      form=undefined;await refresh();alert(`Stage is now ${stageLabels[picked]}.`)
    })
  /** The ceiling on how far agents may go to prove something. The saved access mode can only lower it, never raise it. */
  const proofForm=()=>fields('Set the proof level',[
    {label:'Agents may go as far as',value:proofLevelLabels[(panel?.proofLevel??1) as 0|1|2],options:proofLevels.map(level=>proofLevelLabels[level])}],async values=>{
      const picked=proofLevels.find(level=>proofLevelLabels[level]===values[0])
      if(picked===undefined)throw new Error('Pick a proof level.')
      const result=await rpc.call('proof-level',{panel:selectedPanel,level:picked})
      form=undefined;await refresh()
      alert(result.effective===picked?`Agents may now go as far as ${proofLevelLabels[picked]}.`
        :`Saved, but the scope's access mode holds this investigation at ${result.meaning}. Change the access mode in Scope to go further.`,result.effective===picked?'info':'progress')
    })
  /** Research notes written outside Kraflr, read in as records. Each section is validated exactly as a typed record would be. */
  const importForm=()=>fields('Import research notes',[{label:'Path to a Markdown file',value:''}],async values=>{
    const path=values[0]!.trim()
    if(!path)throw new Error('Give the path to a Markdown file.')
    const text=await readFile(isAbsolute(path)?path:join(process.cwd(),path),'utf8').catch(()=>{throw new Error('Could not read that file.')})
    const result=await rpc.call('import-journal',{panel:selectedPanel,text})
    form=undefined;await refresh()
    show('Imported research notes',[`${result.imported} record(s) saved.`,
      ...(result.ids?.length?['',...result.ids]:[]),
      ...(result.problems?.length?['','Not imported:',...result.problems]:[]),
      '','Each section needs a heading naming the record type ("## Anomaly", "## Application profile") and `- field: value` lines beneath it. A repeated field adds a line.'])
  })
  /** Which models the researcher is willing to have work on this target. A warning on the pane, never a block: see the text below. */
  const modelListForm=()=>void action(async()=>{
    const current=await rpc.call('model-allow-list',{panel:selectedPanel})
    fields('Models allowed on this panel',[{label:'Models, comma separated (blank allows any)',value:(current.models??[]).join(', ')}],async values=>{
      const result=await rpc.call('model-allow-list',{panel:selectedPanel,models:values[0]!.split(',').map(item=>item.trim()).filter(Boolean)})
      form=undefined;await refresh()
      alert(result.models.length?`Allowed on this panel: ${result.models.join(', ')}. A session on anything else is marked, not stopped.`:'Any model may work on this panel.')
    })
  })
  /** The compiled state, as the agents receive it. Useful for reading it yourself, or pasting it into a model outside Kraflr. */
  /** The part of a source review's scope that Kraflr sets itself. Shown in full, and not editable. */
  const sourceRules=()=>{const scope=panel?.scopeHistory[0];if(!scope){show('Source rules',['Save a scope first.']);return}
    show('Source rules · set by Kraflr, read-only',[...(agentClones(scope)?['Getting the source','',...acquisitionRules(scope),'']:['Kraflr uses the clone or checkout already named in this scope; agents do not fetch it.','']),
      'Git history','',...historyRules(scope.checkoutPath??scope.sourceFolder??'')])}
  const packView=async()=>{const result=await rpc.call('pack',{panel:selectedPanel});show('Compiled investigation state',String(result.markdown).split('\n'))}
  /** Every time a model declined authorized work, and what it cost. Kraflr records these; it never works around one. */
  const refusalView=async()=>{
    const result=await rpc.call('model-events',{offset:0}) as {events:ModelEvent[];more:boolean;rates:RefusalRate[]}
    const lines=result.events.length?result.events.map(event=>`${event.at.slice(0,16).replace('T',' ')} · ${refusalOutcomeLabels[event.outcome]} · ${event.model||'model not recorded'}${event.provider?' ('+event.provider+')':''}${event.task?`\n    ${event.task}`:''}${event.detail?`\n    ${event.detail}`:''}`)
      :['Nothing recorded. Agents log one with `kraflr agent refusal --outcome … --task "…"`, and you can add one here.']
    const rates=result.rates.filter(day=>day.rate!==null).slice(0,7).map(day=>`${day.date}: ${day.events} event(s) across ${day.sessions} session(s)`)
    show('Refusal log',[...(rates.length?['Recent days',...rates,'']:[]),...lines,'',
      'Kraflr records refusals so you can choose a different model or a different route. It does not and will not rewrite a prompt to get around one.'])
  }
  /** The coverage ledger: what was assessed, not only what was found — so "reviewed and cleared" reads apart from "nobody looked." */
  const coverageView=async()=>{
    const result=await rpc.call('coverage',{panel:selectedPanel}) as {rows:CoverageRow[];counts:Record<CoverageOutcome,number>}
    if(!result.rows.length){show('Coverage ledger',['No coverage recorded for this scope yet.','',
      'Agents record what they assess with `kraflr agent coverage --surface "…" --risk "…" --outcome ruled_out|proof_gap|needs_follow_up|confirmed|not_applicable`.','',
      'The ledger lets the record say what was reviewed and cleared, not only what was found.']);return}
    const open=openCoverageOutcomes.reduce((total,kind)=>total+(result.counts[kind]??0),0)
    const lines:string[]=[coverageSummaryLine(result.counts)||'',open?`${open} still open — resolve or carry forward, do not drop.`:'All recorded surfaces are resolved.','']
    for(const outcome of coverageOutcomes){
      const rows=result.rows.filter(row=>row.outcome===outcome)
      if(!rows.length)continue
      lines.push(`${coverageOutcomeLabels[outcome]} (${rows.length})`)
      for(const row of rows)lines.push(`  ${row.surface} · ${row.riskArea}${row.evidence?`\n    ${row.evidence.replace(/\s+/g,' ').slice(0,300)}`:''}`)
      lines.push('')
    }
    show('Coverage ledger',lines)
  }
  /** One research record in full, with every field as the agent wrote it and the history behind it if it was revised. */
  function showJournalRecord(record:JournalRecord){
    const lines:string[]=[`${journalGlyph(record.type)} ${journalLabels[record.type]} · ${record.id}`,
      `Recorded by ${record.agentLabel}${record.model?` (${record.model}${record.provider?', '+record.provider:''})`:''} · ${ago(record.createdAt)} · ${record.createdAt} · scope revision ${record.scopeVersion}`]
    if(record.supersedes)lines.push(`Revises ${record.supersedes}, which is kept.`)
    lines.push('')
    for(const[field,value]of Object.entries(record.payload as Record<string,unknown>)){
      if(value===undefined||value===''||(Array.isArray(value)&&!value.length))continue
      const label=field.replace(/([A-Z])/g,' $1').replace(/^./,first=>first.toUpperCase())
      if(Array.isArray(value)){
        lines.push(`${label}:`)
        for(const item of value)lines.push('  - '+(typeof item==='object'&&item?`${(item as {text:string}).text}${(item as {kind?:string}).kind?` [${(item as {kind:string}).kind}]`:''}${(item as {source?:string}).source?` — ${(item as {source:string}).source}`:''}`:String(item)))
      }
      else lines.push(`${label}: ${String(value)}`)
      lines.push('')
    }
    show(journalSummary(record).slice(0,70)||journalLabels[record.type],lines)
  }
  /**
   * A nudge for a lead an agent has not got round to checking: it sends "verify this lead" and nothing else. How the agent checks it is its own
   * call, and it records the outcome itself with confirm or kill. Nothing is started, approved or tracked here.
   */
  const verifyLead=(lead:EvidenceLead)=>action(async()=>{const result=await rpc.call('verify',{panel:selectedPanel,leadId:lead.id});menu=undefined;alert(`Asked ${result.agent} to verify this lead.`,'progress')})
  /** After a Finding is accepted: ask an agent to hunt the same flaw pattern elsewhere in the scope. Nothing starts unless the researcher chooses. */
  function offerVariants(lead:EvidenceLead){
    const hasChild=sessions.some(agent=>agent.panelId===selectedPanel&&!agent.parent&&agent.state==='running')
    const hunt=(who:'child'|'parent')=>action(async()=>{const result=await rpc.call('variants',{panel:selectedPanel,leadId:lead.id,who});menu=undefined;alert(result.agent+' is hunting the same pattern. New hits appear in the Leads tab.','progress')})
    show('Hunt the same pattern elsewhere?',['Variant hunting asks an agent to look for the same flaw (the same missing check, sink or unsafe helper) in the rest of the scope, and to record each real hit as a new lead.','The Parent keeps working in its own pane while a Child hunts.'],[
      ...(hasChild?[{label:'Ask a Child agent',run:()=>hunt('child')}]:[]),
      {label:'Ask the Parent',run:()=>hunt('parent')},
      {label:'Not now',run:()=>{menu=undefined;mark()}},
    ])
  }
  /** Challenging a lead needs a second pair of eyes, but a Child is not always running (or even installed, on some setups): offer the Parent too, the same choice already given for variant hunting. */
  function offerChallenge(lead:EvidenceLead){
    const hasChild=sessions.some(agent=>agent.panelId===selectedPanel&&!agent.parent&&agent.state==='running')
    const ask=(who:'child'|'parent')=>action(async()=>{const result=await rpc.call('challenge',{panel:selectedPanel,leadId:lead.id,who});menu=undefined;alert(result.agent+' is trying to disprove this lead. Its verdict is added to the lead when it finishes; your Parent keeps working.','progress')})
    show('Challenge this lead?',['A challenge asks an agent to try to DISPROVE the lead — a sceptical second pass, ideally on a different model. Its verdict is added to the lead either way.'],[
      ...(hasChild?[{label:'Ask a Child agent',run:()=>ask('child')}]:[]),
      {label:'Ask the Parent',run:()=>ask('parent')},
      {label:'Not now',run:()=>{menu=undefined;mark()}},
    ])
  }
  async function exportFindingsReport(){const saved=await rpc.call('export-report',{panel:selectedPanel});show('Report saved',[saved.path,'','It lists the scope, each accepted Finding with your evidence note and everything the agents attached, what was ruled out and why, and what is still open.'+(panel?.type==='web'?' It also lists the recorded requests.':'')])}
  /** Opens a sub-popup to pick which agent in the current panel the skill is injected into. The skill's text reaches that agent as a researcher-authored message. */
  function offerSkillInject(skill:SkillSummary){
    const live=sessions.filter(agent=>agent.panelId===selectedPanel&&agent.state==='running'&&agent.chat&&!agent.stoppage&&!agent.modelSelectionRequired&&agent.scopeVersion===panel?.scopeVersion)
    const inject=(agent:AgentTerminalInfo)=>action(async()=>{const result=await rpc.call('inject-skill',{panel:selectedPanel,agentId:agent.id,skillId:skill.id});menu=undefined;alert(`"${skill.name}" sent to ${result.agent}. It arrives on the agent's next turn.`,'progress')})
    show(`Inject skill: ${skill.name}`,[skill.description,'','Pick an agent that is running in this panel. The skill is delivered as a researcher-authored message; the agent reads it like any other and applies it from now on.'],[
      ...live.map(agent=>({label:`${agent.label} · ${agent.parent?'Parent':'Child'} · ${agentDetails[agent.kind].name}`,run:()=>inject(agent)})),
      ...(live.length?[]:[{label:'No live agents in this panel to inject into.',run:()=>{menu=undefined;mark()}}]),
    ])
  }
  async function mapView(){const saved=await rpc.call('map',{panel:selectedPanel});show('Attack-surface map',[saved.text?'Saved '+saved.updatedAt:'No map has been saved yet. The first agent to look at the target writes one; every later session reads it first.','',saved.text||''])}
  /** A live, on-demand check of the same two things a session's `kraflr` MCP gateway relies on — not a running agent's own connection, but whether the tools it would get are actually there right now. */
  async function gatewayStatusView(){
    const status=await rpc.call('gateway-status',{})
    const semgrep=status.semgrep.available?`Semgrep: available${status.semgrep.version?' (v'+status.semgrep.version+')':''}.`:`Semgrep: not found${status.semgrep.reason?' — '+status.semgrep.reason:''}. Install it (pip install semgrep) for the background first pass and the semgrep_scan tool.`
    const burp=!status.burp.configured?'Burp: not configured. Use "Set Burp MCP URL" in Agent controls to save your running Burp instance\'s MCP endpoint.'
      :status.burp.connected?`Burp: connected at ${status.burp.url} — proxying ${status.burp.tools} tool(s).`
      :`Burp: configured at ${status.burp.url} but not reachable — ${status.burp.reason}.`
    const hint=status.burp.configured&&!status.burp.connected?burpHint(status.burp.url,status.burp.reason):''
    show('Tool gateway status',['Checked just now, independent of any running agent. Each agent session gets its own gateway process, but it relies on the same two things.','',semgrep,burp,...(hint?['',hint]:[])])
  }
  /** The saved Burp MCP URL survives restarts and needs no shell setup — KRAFLR_BURP_MCP_URL (if set) still overrides it for a one-off session. */
  async function setBurpUrl(){
    const current=await rpc.call('burp-url',{})
    fields(current.fromEnv?'Set Burp MCP URL (KRAFLR_BURP_MCP_URL is overriding this)':'Set Burp MCP URL',[{label:'Burp MCP endpoint (blank to clear)',value:current.fromEnv?'':current.url}],async values=>{
      const saved=await rpc.call('set-burp-url',{url:values[0]!.trim()})
      form=undefined
      alert(saved.url?'Saved. Agents use '+saved.url+' from their next burp_status call.':'Cleared. Agents no longer have Burp configured.','pass')
    })
  }
  /** Live reachability check for the researcher's Chrome CDP endpoint. */
  function killLead(){const item=evidence?.leads?.[listIndex];if(!item||item.tag!=='lead')return;fields('Kill this lead',[{label:'Why is this ruled out?',value:''}],async values=>{
    const lead=await api<EvidenceLead>(`/api/panels/${selectedPanel}/evidence/${encodeURIComponent(item.id)}`)
    await api(`/api/panels/${selectedPanel}/evidence/${encodeURIComponent(item.id)}`,'PUT',{expectedVersion:lead.reviews[0]?.version??0,status:'closed',tag:'killed_lead',note:values[0],nextAction:''});form=undefined;await refresh();alert('Lead closed with its reason; history retained.')
  })}
  /** What the agents did: every request through the scope proxy (blocked ones in red) and each command they ran. Newest first. */
  const trafficLine=(entry:any)=>{const time=String(entry.at).slice(11,19)
    if(entry.kind==='command')return time+' '+entry.agent+' ran '+entry.text
    if(entry.blocked)return time+' BLOCKED '+entry.method+' '+entry.url
    if(entry.outOfScope)return time+' OUT OF SCOPE (HTTPS, not blocked) '+entry.url
    return time+' '+entry.method+' '+(entry.status||'—')+' '+entry.url+(entry.ms!==undefined?' · '+entry.ms+' ms':'')}
  async function trafficMenu(offset=0){const panelId=selectedPanel,page=await rpc.call('traffic',{panel:panelId,offset}),choices:Choice[]=page.entries.map((entry:any)=>({label:trafficLine(entry).slice(0,160),...(entry.blocked||entry.outOfScope?{tone:'error' as const}:{}),run:()=>action(()=>trafficDetail(entry.id,offset))}))
    if(offset>0)choices.push({label:'Newer',run:()=>action(()=>trafficMenu(Math.max(0,offset-25)))})
    if(page.more)choices.push({label:'Older',run:()=>action(()=>trafficMenu(offset+25))})
    show('Traffic and activity',['Requests the agents sent through Kraflr (plain HTTP to your authorized targets), requests it blocked, and the commands the agents ran. Newest first.','A tool that ignores proxy settings is not recorded or blocked here; its command still appears when the agent reports it.',...(page.entries.length?[]:['','Nothing has been recorded yet.'])],choices)
  }
  async function trafficDetail(id:string,offset:number){const entry:any=await rpc.call('traffic',{panel:selectedPanel,id}),side=(label:string,part:any)=>part?['',label,...Object.entries(part.headers).map(([name,value])=>name+': '+value),...(part.body?['',part.body]:[])]:[]
    show(entry.kind==='command'?'Command':entry.blocked?'Blocked request':'Request',[trafficLine(entry),'Agent: '+entry.agent,...(entry.reason?['',entry.reason]:[]),...side('Request',entry.request),...side('Response',entry.response)],[
      ...(entry.kind==='http'&&!entry.blocked?[{label:'Replay as a different account',run:()=>replayForm(entry,offset)}]:[]),
      {label:'Back to the list',run:()=>action(()=>trafficMenu(offset))},
    ],entry.blocked?{text:'Blocked · outside the authorized targets',tone:'error'}:undefined)
  }
  /** The Autorize pattern: resend a captured request with one header swapped for a different account's value and diff the live response against the original. */
  function replayForm(entry:any,offset:number){
    fields('Replay as a different account',[{label:'Header to swap (Cookie, Authorization, …)',value:'Cookie'},{label:"The other account's value for that header",value:''}],async values=>{
      const header=values[0]!.trim(),value=values[1]!.trim()
      if(!header)throw new Error('Name the header to swap.')
      if(!value)throw new Error("Give the other account's value for that header.")
      const result=await rpc.call('replay-cross-account',{panel:selectedPanel,entryId:entry.id,header,value})
      form=undefined
      const summary=`${entry.method} ${entry.url}\nOriginal status: ${result.originalStatus} · Replay status (as a different ${header}): ${result.replayStatus}\n${result.verdict}`
      show('Replay result',[entry.method+' '+entry.url,`Original status: ${result.originalStatus}  ·  Replay status: ${result.replayStatus}`,'',result.verdict,'','Replay response body (first part):',result.body||'(empty)'],[
        {label:'Ask the Parent to confirm and record',run:()=>action(async()=>{const sent=await rpc.call('replay-record',{panel:selectedPanel,summary});menu=undefined;alert(sent.agent+' is reviewing the replay and will record a lead if it holds up.','progress')})},
        {label:'Back to the request',run:()=>action(()=>trafficDetail(entry.id,offset))},
      ],result.similarity>=0.6&&result.originalStatus===result.replayStatus?{text:'Looks the same for a different identity',tone:'error'}:{text:'Looks different',tone:'pass'})
    })
  }
  function recordMenu(){show('Research record',['Full captured replies remain saved with their scope revision.'],[
    ...runs.map(run=>({label:`${run.status} · ${run.objective}`,run:()=>action(()=>showRecord(run.id))})),
    {label:'Export saved research brief to workspace',run:()=>action(async()=>{const result=await api(`/api/panels/${selectedPanel}/research-brief/export`,'POST',{});show('Research brief exported',[result.path??JSON.stringify(result)])})},
    {label:'General evidence',run:()=>action(async()=>{const general=await api(`/api/panels/${selectedPanel}/evidence?tag=general`);show('General evidence',general.leads.map((item:any)=>`${item.title}\n${item.path}:${item.startLine}–${item.endLine}`))})},
  ])}
  async function showRecord(id:string,offset=0){const panelId=selectedPanel,record=await rpc.call('research-record',{panel:panelId,id,offset}),choices:Choice[]=[]
    if(record.offset>0)choices.push({label:'Previous part',run:()=>action(()=>showRecord(id,Math.max(0,record.offset-64_000)))})
    if(record.more)choices.push({label:'Next part of full reply',run:()=>action(()=>showRecord(id,record.offset+64_000))})
    if(record.status==='running')choices.push({label:record.purpose==='collaboration'?'Cancel this exchange':'Stop this research',run:()=>action(async()=>{if(record.purpose==='collaboration')await rpc.call('cancel-communication',{panel:panelId,id});else await api(`/api/panels/${panelId}/research-runs/cancel`,'POST',{id});menu=undefined;await refresh()})})
    show(record.phase,[`Characters ${record.offset+1}–${Math.min(record.offset+64_000,record.total)} of ${record.total}. PageUp / PageDown scroll this part.`,'',record.text],choices)
  }
  async function repositorySuggestion(){const suggestion=await api(`/api/panels/${selectedPanel}/repository-suggestion`)
    if(!suggestion){const agent=parent();if(agent)await openAgent(agent);alert('Ask the parent directly in its terminal to find the official repository.');return}
    show('Review suggested repository',[suggestion.targetName,suggestion.url,'Supporting source: '+suggestion.sourceUrl,suggestion.reason,'Saving changes this scope and stops its earlier-scope agents.'],[{label:'Use this repository in a new scope revision',run:()=>action(async()=>{await api(`/api/panels/${selectedPanel}/scope`,'PUT',{expectedVersion:panel!.scopeVersion,scope:{...scopeInput(panel!.scopeHistory[0]),targetName:suggestion.targetName,repositoryMode:'known',repository:suggestion.url,revision:'HEAD'}});menu=undefined;await refresh()})}])
  }
  function agentMenu(){const selected=chosen();show('Agent controls',['Native /model and tool permissions work inside the selected agent terminal pane.'],[
    ...sessions.filter(item=>item.panelId===selectedPanel&&item.stoppage&&(item.state==='running'||item.state==='exited')).map(item=>({label:`${item.label} stopped · hand its saved context to another agent`,tone:'error' as Tone,run:()=>stoppedAgent(item)})),
    ...(selected?[{label:`This agent · ${selected.label} ›`,run:()=>focusedAgentMenu(selected)}]:[]),
    {label:'Start another agent',run:()=>addAgent()},{label:'Reopen a saved session',run:()=>savedSessions()},
    {label:'Research tools › prompt, map, Semgrep and Burp',run:()=>toolsMenu()},
  ])}
  function focusedAgentMenu(selected:AgentTerminalInfo){show(`${selected.label} · ${agentDetails[selected.kind].name} · ${selected.parent?'Parent':'Child'}`,['Controls for the focused agent only.'],[
    {label:'Open its terminal',run:()=>action(async()=>{menu=undefined;await openAgent(selected)})},
    {label:'Choose / confirm its model',run:()=>action(()=>modelPicker(selected))},
    {label:'Mark native prompt ready (only after checking it)',run:()=>action(async()=>{await rpc.call('ready',{id:selected.id});menu=undefined;alert('Marked ready. Queued work may now enter this native prompt.')})},
    {label:'Stop this agent',tone:'error',run:()=>show('Stop this agent?',[selected.label,'Its process stops; saved scope, evidence and supported conversation remain.'],[{label:'Stop agent',tone:'error',run:()=>action(async()=>{await api(`/api/panels/${selectedPanel}/terminal/${selected.id}/stop`,'POST',{});menu=undefined;await refresh()})}])},
  ])}
  function toolsMenu(){show('Research tools',['Shared by every agent in this panel.'],[
    ...(parent()?[{label:'Kickoff prompt for this scope',run:()=>chooseHuntDepth()}]:[]),
    {label:'Attack-surface map',run:()=>action(mapView)},{label:'Tool gateway status (Semgrep, Burp)',run:()=>action(gatewayStatusView)},{label:'Set Burp MCP URL',run:()=>action(setBurpUrl)},
  ])}
  /** Live panes that print a provider limit without any hook reporting it are treated as stopped too, so the pop-up and the red marker do not depend on the CLI's own signalling. */
  function noteScreenLimits(){for(const agent of sessions){if(agent.state!=='running'||agent.stoppage||agent.kind==='opencode')continue;const line=visibleLimit(screenLines(agent));if(line)agent.stoppage={kind:'limit',reason:`${agentDetails[agent.kind].name} shows: ${line}`,at:'screen:'+line}}}
  function checkStoppage(){
    if(menu||form)return
    const agent=sessions.find(item=>item.stoppage&&(item.state==='running'||item.state==='exited')&&!toldAboutStop.has(item.id+':'+item.stoppage.at))
    if(!agent)return
    toldAboutStop.add(agent.id+':'+agent.stoppage!.at);stoppedAgent(agent)
  }
  /** Say which agent stopped and why, and offer its saved context to the agents that are still running. */
  function stoppedAgent(agent:AgentTerminalInfo){
    const stop=agent.stoppage;if(!stop)return
    const name=agentDetails[agent.kind].name,panelName=panels.find(item=>item.id===agent.panelId)?.name??'this panel'
    const others=sessions.filter(item=>item.panelId===agent.panelId&&item.id!==agent.id&&item.state==='running'&&item.chat&&!item.stoppage&&!item.modelSelectionRequired)
    const headline=stop.kind==='limit'?`${agent.label} hit its usage limit`:stop.kind==='exited'?`${agent.label} stopped unexpectedly`:`${agent.label} stopped`
    show('Agent stopped',[`${agent.label} · ${name} · ${agent.parent?'Parent':'Child'} · ${panelName}`,'',stop.reason,'',
      others.length?'Kraflr saved what it was working on: its assignments, and its latest replies. Hand that context to a running agent so the work continues.':'No other agent is running in this panel. Start one, then hand the saved context over from Agent controls.'],
      [...others.map(other=>({label:`Hand saved context to ${other.label} · ${agentDetails[other.kind].name} · ${other.parent?'Parent':'Child'}`,run:()=>handoffTo(agent,other)})),...(others.length?[]:[{label:'Start another agent',run:()=>addAgent()}])],{text:headline,tone:'error'})
    alert(headline,'error')
  }
  const handoffTo=(from:AgentTerminalInfo,to:AgentTerminalInfo)=>action(async()=>{
    await rpc.call('handoff',{panel:from.panelId,from:from.id,to:to.id})
    menu=undefined;alert(`Saved context from ${from.label} is going to ${to.label}.`,'progress');await refresh()
  })
  async function attention(){const requests=await api<AgentAttention[]>('/api/agents/attention');for(const agent of sessions.filter(item=>item.kind!=='opencode'&&item.state==='running'))if(['approval','question'].includes(agentState(agent)))requests.push({panelId:agent.panelId,terminalId:agent.id,permissions:[],question:true});show('Agent attention',['Use native terminal panes for their questions and approvals. This view also exposes exact managed OpenCode requests.'],requests.filter(item=>item.permissions.length||item.question).map(item=>({label:sessions.find(agent=>agent.id===item.terminalId)?.label??item.terminalId,run:()=>{
    const permission=item.permissions[0];if(!permission){const agent=sessions.find(agent=>agent.id===item.terminalId);if(agent)focusAgent(agent);return}
    show(permission.action,[permission.description??'',...permission.resources],[
      ...(permission.canApprove?[{label:'Allow this exact request once',run:()=>action(async()=>{await api(`/api/panels/${item.panelId}/terminal/${item.terminalId}/decision`,'POST',{id:permission.id,decision:'once',fingerprint:permission.fingerprint});menu=undefined})}]:[]),
      {label:'Deny',run:()=>action(async()=>{await api(`/api/panels/${item.panelId}/terminal/${item.terminalId}/decision`,'POST',{id:permission.id,decision:'reject',fingerprint:permission.fingerprint});menu=undefined})},
    ])
  }})))}

  async function openAgent(agent:AgentTerminalInfo){selectedPanel=agent.panelId;view='Agents';paneIndex=Math.max(0,visible().findIndex(item=>item.id===agent.id));nativeInput=true;menu=undefined;form=undefined;mark()}
  function ensurePane(agent:AgentTerminalInfo,pane:Pane,cols:number,rows:number){
    if(pane.attaching||pane.error||pane.owned&&pane.cols===cols&&pane.rows===rows)return
    pane.attaching=true
    void rpc.call('terminal-attach',{id:agent.id,cols,rows}).then(()=>{
      if(screens.get(agent.id)!==pane)return
      pane.owned=true;pane.cols=cols;pane.rows=rows;pane.screen.resize(cols,rows);mark()
    }).catch(error=>{pane.owned=false;pane.error=error.message;mark()}).finally(()=>{pane.attaching=false})
  }
  async function retryPane(agent:AgentTerminalInfo,pane:Pane){try{await rpc.call('watch',{id:agent.id});pane.error='';mark()}catch(error){pane.error=error instanceof Error?error.message:'Could not reconnect this pane.';mark()}}
  function sendNative(agent:AgentTerminalInfo,text:string,generated=false){
    const pane=screens.get(agent.id);if(!pane?.owned){if(!generated)alert('This pane is still connecting.');return}
    if(!generated&&agent.kind==='opencode'&&!/^\x1b\[</.test(text)){let line=typedLine.get(agent.id)??''
      for(const ch of text.replace(/\x1b\[20[01]~/g,'').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'')){if(ch==='\r'){if(line.trim()&&!line.trim().startsWith('/'))typedPrompt.add(agent.id);line=''}else if(ch==='\x7f'||ch==='\b')line=line.slice(0,-1);else if(ch==='\x03'||ch==='\x15')line='';else if(ch>=' ')line=(line+ch).slice(0,200)}
      typedLine.set(agent.id,line)}
    if(pane.queue.reduce((size,item)=>size+item.text.length,0)+text.length>128_000){nativeInput=false;alert('Terminal input is backed up. Wait for this pane to reconnect.');return}
    for(let at=0;at<text.length;at+=60_000)pane.queue.push({text:text.slice(at,at+60_000),generated})
    if(pane.sending)return
    pane.sending=true
    void(async()=>{try{while(pane.queue.length&&!ended){const item=pane.queue.shift()!;await rpc.call('input',{panel:agent.panelId,id:agent.id,...item})}}catch(error){pane.queue=[];pane.owned=false;pane.error=error instanceof Error?error.message:'Terminal input disconnected.';nativeInput=false;alert(pane.error)}finally{pane.sending=false;mark()}})()
  }
  const input=new TerminalInput()
  function submitForm(){if(!form||busy)return;const current=form;formError='';void action(()=>current.submit(current.fields.map(item=>item.value)))}
  function cycle(field:Field,direction=1){if(!field.options)return;const choices=field.options;field.value=choices[(choices.indexOf(field.value)+direction+choices.length)%choices.length]!;field.onChange?.()}
  function invoke(choice:Choice|undefined){if(!choice||busy)return;const result=choice.run();if(result instanceof Promise)void result.catch(error=>alert(error.message));mark()}
  function key(event:Key){mark()
    if(form){
      const count=form.fields.length,total=count+2+(formError&&selectedPanel?1:0),field=form.fields[form.selected]
      if(event.name==='escape'){form=undefined;formError='';return}
      if(['tab','down','backtab','up'].includes(event.name)){form.selected=(form.selected+(['backtab','up'].includes(event.name)?total-1:1))%total;return}
      if(event.name==='enter'){
        if(form.selected===count)submitForm()
        else if(form.selected===count+1){form=undefined;formError=''}
        else if(form.selected===count+2)scopeForm(true)
        else form.selected=Math.min(count,form.selected+1)
        return
      }
      if(!field)return
      if(field.options){if(event.name==='left'||event.name==='right'||event.text===' ')cycle(field,event.name==='left'?-1:1);return}
      const chars=Array.from(field.value),pos=Math.min(chars.length,field.cursor??chars.length)
      if(event.name==='left')field.cursor=Math.max(0,pos-1)
      else if(event.name==='right')field.cursor=Math.min(chars.length,pos+1)
      else if(event.name==='home')field.cursor=0
      else if(event.name==='end')field.cursor=chars.length
      else if(event.name==='backspace'&&pos){chars.splice(pos-1,1);field.value=chars.join('');field.cursor=pos-1}
      else if(event.name==='delete'){chars.splice(pos,1);field.value=chars.join('')}
      else if(event.name==='text'){const inserted=Array.from(event.text!.replace(/[\r\n\x00-\x1f]/g,' ')).slice(0,8000-chars.length);chars.splice(pos,0,...inserted);field.value=chars.join('');field.cursor=pos+inserted.length}
      return
    }
    if(menu){
      if(event.name==='escape'){menu=undefined;return}
      if(['tab','down','backtab','up'].includes(event.name))menu.selected=(menu.selected+(['backtab','up'].includes(event.name)?menu.choices.length-1:1))%menu.choices.length
      if(event.name==='pageup')menu.scroll=Math.max(0,menu.scroll-8)
      if(event.name==='pagedown')menu.scroll+=8
      if(event.name==='enter')invoke(menu.choices[menu.selected])
      return
    }
    // The function keys are the ones printed beside the controls they run, and nothing else. They work from the workspace,
    // never from inside an agent pane: a focused pane takes its own keystrokes before this handler ever sees them.
    if(event.name==='f1'){enterCopyMode();return}
    if(event.name==='f2'){help();return}
    if(event.name==='f3'){finish();return}
    if(view==='Investigation'){
      if(event.name==='f5'){scopeForm();return}
      if(event.name==='f6'){panelChooser();return}
      if(event.name==='f7'){void action(attention);return}
    }
    if(['tab','right','down','backtab','left','up'].includes(event.name)&&hits.length){focus=(focus+(['backtab','left','up'].includes(event.name)?hits.length-1:1)+hits.length)%hits.length;return}
    if(event.name==='enter'&&focus>=0)hits[focus]?.action()
    // Letter keys and custom control chords are deliberately not application commands.
  }
  function route(event:TerminalInputEvent){
    if(event.type==='background'){if(waitingForBackground&&!hostBackground){hostBackground=event.color;backgroundReceived()}return}
    if(event.type==='escape'){if(nativeInput&&!menu&&!form&&chosen())sendNative(chosen()!,'\x1b');else key({name:'escape'});return}
    if(event.type==='data'){
      // A fixed chord to reach Copy mode even when the Select button has no room to draw (a narrow terminal) or a pane has
      // captured native input: nothing in Claude Code, OpenCode or Cline binds Ctrl+\ by default, so it is always free.
      if(event.text==='\x1c'){enterCopyMode();return}
      if(nativeInput&&!menu&&!form&&chosen())sendNative(chosen()!,event.text);else for(const item of decoder.feed(event.text))key(item);return
    }
    const region=!menu&&!form?regions.find(item=>event.x>=item.rect.x&&event.x<item.rect.x+item.rect.w&&event.y>=item.rect.y&&event.y<item.rect.y+item.rect.h):undefined
    if(region){const pane=screens.get(region.agent.id)!,mouse=pane.screen.terminal.modes.mouseTrackingMode!=='none'
      if(event.button>=64){if(event.pressed){if(mouse)sendNative(region.agent,`\x1b[<${event.button};${event.x-region.rect.x+1};${event.y-region.rect.y+1}M`);else{pane.scroll=Math.max(0,Math.min(pane.screen.terminal.buffer.active.baseY,pane.scroll+(event.button===64?3:-3)));mark()}}return}
      if(!event.pressed){if(nativePointer===region.agent.id&&mouse)sendNative(region.agent,`\x1b[<${event.button};${event.x-region.rect.x+1};${event.y-region.rect.y+1}m`);nativePointer='';return}
      if(event.button===0){const focused=nativeInput&&chosen()?.id===region.agent.id;paneIndex=region.index;nativeInput=true;focus=-1;if(focused&&mouse){nativePointer=region.agent.id;sendNative(region.agent,`\x1b[<0;${event.x-region.rect.x+1};${event.y-region.rect.y+1}M`)}mark();return}
    }
    nativePointer=''
    if(event.button>=64){if(event.pressed&&menu){menu.scroll=Math.max(0,menu.scroll+(event.button===64?-3:3));mark()}return}
    if(!event.pressed||event.button!==0)return
    const index=hits.findLastIndex(item=>event.x>=item.x&&event.x<item.x+item.w&&event.y>=item.y&&event.y<item.y+item.h)
    if(index>=0){nativeInput=false;focus=index;hits[index]!.action();mark()}
  }
  function data(text:string){if(copyMode){exitCopyMode();return}clearTimeout(escapeTimer);for(const event of input.feed(text))route(event);if(input.buffer==='\x1b')escapeTimer=setTimeout(()=>{for(const event of input.flushEscape())route(event)},35)}
  function screenLines(agent:AgentTerminalInfo){
    const pane=screens.get(agent.id),buffer=pane?.screen.terminal.buffer.active,lines:string[]=[]
    if(buffer&&pane)for(let row=0;row<pane.rows;row++)lines.push(buffer.getLine(buffer.baseY+row)?.translateToString(true)??'')
    return lines
  }
  function agentState(agent:AgentTerminalInfo){
    const pane=screens.get(agent.id),lines=screenLines(agent),native=agent.kind!=='opencode'
    // A native pane reports its own turns. Redraws, typing and a run it is only waiting on do not make it busy.
    const busyNow=native?agent.readinessReason==='Working':assignedWork(agent.id,runs)
    return activity(agent,requests.find(item=>item.terminalId===agent.id),native?visibleAttention(lines,agent.kind):undefined,busyNow,!native&&Date.now()-(pane?.lastOutput??0)<1200)
  }
  function focusAgent(agent:AgentTerminalInfo){selectedPanel=agent.panelId;view='Agents';paneIndex=Math.max(0,sessions.filter(item=>item.panelId===agent.panelId&&item.state==='running').findIndex(item=>item.id===agent.id));menu=undefined;form=undefined;void refresh();void action(()=>openAgent(agent));mark()}
  function render(){if(ended||!dirty||drawing||process.stdout.writableLength>512_000)return;drawing=true;dirty=false
    const width=Math.max(1,process.stdout.columns||100),height=Math.max(1,process.stdout.rows||30),frame=new Frame(width,height);hits=[];regions=[];let cursor=''
    const hit=(r:Rect,fn:()=>void)=>{const index=hits.length;hits.push({...r,action:fn});return index===focus&&!nativeInput&&!menu&&!form}
    let headerRight=width
    // Buttons are chips on a lighter background and tabs are plain text with a marker; neither needs brackets to read as clickable.
    const button=(x:number,y:number,label:string,fn:()=>void,primary=false,max=width-x)=>{const text=` ${label} `,w=Math.min(text.length,max),selected=hit({x,y,w,h:1},fn);frame.text(x,y,text,w,selected?'\x1b[7m'+c.accent:c.chip+(primary?c.bold+c.accent:c.ink));return w+1}
    const tab=(x:number,y:number,label:string,fn:()=>void,current:boolean,max:number)=>{const selected=hit({x,y,w:max,h:1},fn);frame.text(x,y,(current?'▎ ':'  ')+label,max,selected?c.chip+c.ink:current?c.bold+c.accent:c.ink)}
    // Left strip holds the workspace tabs; the right strip shows the live agents in the selected panel.
    // The right strip only appears on wider terminals so narrow sessions keep as much room as possible for the center.
    // Investigation is the one full-width screen: its three columns already carry the agents and spaces the sidebar lists,
    // and the sidebar's other tabs only mean anything once a panel is open.
    const active=sessions.filter(item=>item.state==='running'),side=view==='Investigation'?0:width>=110?23:width>=75?20:0
    const rightSide=selectedPanel&&view!=='Investigation'&&side&&width>=100?28:0
    if(view==='Investigation'){
      // One bar: the wordmark and where you are on the left, the workspace in four numbers in the middle, and the controls
      // that are always available on the right, each naming the key that runs it.
      frame.text(1,0,'KRAFLR',Math.max(0,Math.min(6,width-1)),c.bold+c.accent)
      if(width>=26)frame.text(8,0,'• INVESTIGATION',Math.max(0,width-9),c.bold+c.ink)
      // Right-aligned, widest first, each dropped when the bar runs out of room rather than squeezed.
      let right=width-1
      const place=(label:string,fn:()=>void,need:number)=>{const w=label.length+2;if(right-w<need)return;right-=w+1;button(right+1,0,label,fn)}
      place('[F3] Detach',finish,30)
      place('[F2] Help',help,30)
      place('[F1] Select',enterCopyMode,40)
      headerRight=right
    }
    else{
      if(width>=85)button(width-26,0,'Select',enterCopyMode)
      button(width-17,0,'Help',help);button(width-10,0,'Detach',finish)
    }
    if(side){
      const divider=height-9
      for(let y=1;y<height-1;y++)frame.text(side-1,y,'│',1,c.border)
      tab(0,2,'Investigation',()=>{view='Investigation';focus=-1;mark()},view==='Investigation',side-1)
      button(1,4,'New panel',()=>scopeForm(),false,side-3)
      frame.text(1,6,'RESEARCH SPACES',side-2,c.muted)
      const count=Math.min(panels.length,Math.max(1,Math.min(8,divider-11-Math.max(1,active.length)*2)))
      panels.slice(0,count).forEach((item,index)=>{const y=7+index,selected=hit({x:0,y,w:side-1,h:1},()=>select(item.id));frame.text(1,y,`${item.id===selectedPanel?'◆':'·'} ${item.name}`,side-2,selected?c.chip+c.ink:item.id===selectedPanel?c.bold+c.accent:c.ink)})
      if(panels.length>count)button(1,7+count,'All panels',panelChooser,false,side-3)
      const agentY=Math.max(10,8+count+(panels.length>count?1:0)),step=divider-agentY-2>=active.length*2?2:1
      frame.text(1,agentY,'LIVE AGENTS',side-2,c.muted)
      active.slice(0,4).forEach((agent,index)=>{const y=agentY+2+index*step;if(y>=divider)return;const state=agentState(agent),tone=toneColor[activityTone[state]],selected=hit({x:0,y,w:side-1,h:Math.min(step,divider-y)},()=>focusAgent(agent));frame.text(1,y,activityGlyph(state),1,tone);frame.text(3,y,`${agent.label} / ${agent.parent?'Parent':'Child'}`,side-4,selected?c.chip+c.ink:c.ink);if(step===2&&y+1<divider)frame.text(3,y+1,agent.stoppage&&state!=='approval'?activityLabels[state]:agent.readinessReason??`${activityLabels[state]} · ${panels.find(item=>item.id===agent.panelId)?.name??''}`,side-4,state==='limit'||state==='stopped'?c.red:c.muted)})
      if(!active.length)frame.text(1,agentY+2,'· No sessions yet',side-2,c.muted)
      frame.text(0,divider,'─'.repeat(side-1)+'┤',side,c.border)
      frame.text(1,divider+1,selectedPanel?'PANEL WORKSPACE':'OPEN A RESEARCH SPACE',side-2,c.muted)
      if(selectedPanel){const findingsTotal=(counts?.lead??0)+(counts?.killed_lead??0)+(counts?.finding??0)
        const total:Partial<Record<TabName,number>>={Findings:findingsTotal||undefined,Journal:journal?.counts.total||undefined}
        // Clicking an active tab toggles it off: the center returns to the agent panes, which is the default when no tab is selected.
        tabs.forEach((name,index)=>{const active=view===name;tab(0,divider+2+index,total[name]?`${name} (${total[name]})`:name,()=>{view=active?'Agents':name;listIndex=0;evidenceOffset=0;evidence=undefined;journalOffset=0
          // Skills list reads live each time the tab opens so a new .md file in <dataDir>/skills appears without a restart.
          if(view==='Skills')void action(async()=>{const loaded=await rpc.call('skills',{});skills=loaded.skills??[]})
          void refresh();mark()},active,side-1)})}
    }
    const area:Rect={x:side?side:0,y:5,w:width-side-rightSide,h:Math.max(1,height-6)}
    // Right-side strip: the live agents in this panel, click to focus; collapsed on narrow terminals.
    if(rightSide){const rx=width-rightSide
      for(let y=1;y<height-1;y++)frame.text(rx,y,'│',1,c.border)
      frame.text(rx+2,2,'THIS PANEL',rightSide-3,c.muted)
      const localAgents=active.filter(item=>item.panelId===selectedPanel)
      if(!localAgents.length){frame.text(rx+2,4,'No agents yet',rightSide-3,c.muted);button(rx+2,6,'New session',addAgent,true,rightSide-3)}
      else localAgents.slice(0,8).forEach((agent,index)=>{const y=4+index*3,state=agentState(agent),tone=toneColor[activityTone[state]],selected=hit({x:rx+1,y,w:rightSide-2,h:2},()=>focusAgent(agent)),isFocused=nativeInput&&chosen()?.id===agent.id
        // An agent that is paused for an approval or question shows a loud red badge next to its label, so the researcher sees who needs them without opening every pane.
        const attention=state==='approval'?' APPROVAL ':state==='question'?' QUESTION ':''
        const labelMax=Math.max(5,rightSide-5-(attention.length+(attention?1:0)))
        frame.text(rx+2,y,activityGlyph(state),1,tone)
        frame.text(rx+4,y,`${agent.label} / ${agent.parent?'Parent':'Child'}`,labelMax,selected?c.chip+c.ink:isFocused?c.bold+c.accent:c.ink)
        if(attention){const cx=rx+rightSide-attention.length-1;frame.text(cx,y,attention,attention.length,c.bold+c.red+c.chip)}
        // A session that has never read the saved state is working from the conversation alone. Worth saying, never worth blocking.
        const reason=agent.stoppage?agent.stoppage.reason:attention?(state==='approval'?'Review in this pane':'Answer in this pane'):agent.methodWarning?'Has not read the saved state':agent.readinessReason??`${activityLabels[state]} · ${agentDetails[agent.kind].name}`
        frame.text(rx+4,y+1,reason,rightSide-5,agent.stoppage||state==='limit'||state==='stopped'||attention?c.red:agent.methodWarning?c.gold:c.muted)})
    }
    const centered=(y:number,text:string,color=c.ink)=>{const label=clean(text).slice(0,area.w-2);frame.text(area.x+Math.max(0,Math.floor((area.w-label.length)/2)),y,label,area.w,color)}
    if(view!=='Investigation')centered(1,(panel?.name??panels.find(item=>item.id===selectedPanel)?.name??'Research space').toUpperCase(),c.bold+c.ink)
    const localAgents=active.filter(item=>item.panelId===selectedPanel).length
    // The stage and proof level ride in the header, because they decide what the agents are allowed to do next.
    const stageChip=view!=='Investigation'&&stage?`  ·  ${stageLabels[stage.current.stage]}  ·  ${proofLevelLabels[(panel?.proofLevel??1) as 0|1|2]}`:''
    if(view!=='Investigation')centered(2,`${active.length}/4 Agents active  ·  ${localAgents} in this panel  ·  ${view}${stageChip}`,c.muted)
    let x=area.x
    const workflow=runs.find(run=>run.status==='running'&&run.purpose!=='collaboration')
    if(view==='Agents'&&workflow)centered(3,`${orbit()} Team / ${workflow.phase}`,c.gold)
    x=area.x
    const tool=(label:string,fn:()=>void,primary=false)=>{if(x+label.length+3<=width)x+=button(x,4,label,fn,primary)}
    if(view==='Investigation'){/* its action row is drawn below the wordmark, where the screen's own layout puts it */}
    else if(view==='Agents'){
      // What needs you comes first; controls that are always there follow a divider; leaving the pane sits at the right edge.
      const waiting=new Set([...requests.filter(item=>item.permissions.length||item.question).map(item=>item.terminalId),...active.filter(agent=>['approval','question'].includes(agentState(agent))).map(agent=>agent.id)]).size
      const kickoff=Boolean(parent()&&panel?.scopeVersion&&!researchStarted())
      if(waiting)tool(`Approvals (${waiting})`,()=>void action(attention),true)
      if(kickoff)tool('Kickoff prompt',chooseHuntDepth,true)
      if(x>area.x){frame.text(x,4,'│',1,c.border);x+=2}
      tool('New session',addAgent);if(panel?.type==='web')tool('Traffic',()=>void action(()=>trafficMenu()));if(!side){tool('Agent controls',agentMenu);tool('Record',recordMenu);tool('Tools',toolsMenu)}
      if(nativeInput){x=Math.max(x,width-'Workspace controls'.length-3);tool('Workspace controls',()=>{nativeInput=false;mark()})}
    }
    else if(view==='Scope'){tool('Edit scope',()=>scopeForm(true),true);if(panel?.type!=='web'){tool('Review repository',()=>void action(repositorySuggestion));tool('Source rules',sourceRules)};tool('Attack-surface map',()=>void action(mapView))}
    else if(view==='Findings'){const current=evidence?.leads?.[listIndex];if(current&&current.tag==='lead')tool('Rule out selected lead',killLead);tool('Export report',()=>void action(exportFindingsReport));if(evidenceOffset)tool('Previous',()=>{evidenceOffset=Math.max(0,evidenceOffset-25);listIndex=0;void refresh()});if(evidence?.more)tool('Next',()=>{evidenceOffset+=25;listIndex=0;void refresh()})}
    else if(view==='Journal'){tool('Set stage',stageForm,true);tool('Set proof level',proofForm);tool('Compiled state',()=>void action(packView));tool('Coverage',()=>void action(coverageView));tool('Refusal log',()=>void action(refusalView));tool('Import notes',importForm);tool('Models allowed',modelListForm)
      if(journalOffset)tool('Previous',()=>{journalOffset=Math.max(0,journalOffset-25);listIndex=0;void refresh()})
      if(journal?.more)tool('Next',()=>{journalOffset+=25;listIndex=0;void refresh()})}
    if(width<75||height<25){frame.text(2,9,'Resize to at least 75 × 25 for the workspace.',width-4,c.gold)}
    else if(view==='Investigation'){
      // The workspace screen: identity, the controls that are always available, then three sections — who is working, what
      // needs you, and where the research lives. Each section draws itself into whatever box the layout gives it, so the
      // same code serves three columns on a wide terminal, two on a medium one and a single stack on a narrow one.
      const totals=(investigation?.counts??[]).reduce((acc:{open:number;findings:number},item:any)=>
        ({open:acc.open+Math.max(0,item.total-item.closed-item.findings),findings:acc.findings+(item.findings??0)}),{open:0,findings:0})
      const stale=(investigation?.stale??[]) as {panelId:string;panelName:string;days:number;text:string}[]
      const numbers=`${active.length}/4 Agents active  │  ${panels.length} research space${panels.length===1?'':'s'}  │  ${totals.open} lead${totals.open===1?'':'s'}  │  ${totals.findings} finding${totals.findings===1?'':'s'}`
      const barRoom=headerRight-26>numbers.length
      if(barRoom)frame.text(26+Math.max(0,Math.floor((headerRight-26-numbers.length)/2)),0,numbers,headerRight-26,c.muted)
      frame.text(0,1,'─'.repeat(width),width,c.border)

      // Identity. The wordmark is dropped first when the terminal is short, the tagline second.
      const logoWidth=kraflrAscii[0]!.length
      let y=2
      if(height>=28&&width>=logoWidth+4){
        y++
        kraflrAscii.forEach((line,index)=>frame.text(Math.max(0,Math.floor((width-logoWidth)/2)),y+index,line,logoWidth,c.bold+c.accent))
        y+=kraflrAscii.length
      }
      if(height>=26){
        const tagline='FOLLOW THE EVIDENCE · KEEP THE THREAD'
        frame.text(Math.max(0,Math.floor((width-tagline.length)/2)),y++,tagline,width,c.muted)
      }
      // When the top bar had no room for the numbers, they go here instead, where there always is.
      if(!barRoom&&numbers.length<=width-2)frame.text(Math.max(0,Math.floor((width-numbers.length)/2)),y++,numbers,width,c.muted)
      y++

      // The three controls, named by the keys that run them, on their own band between two rules.
      frame.text(0,y++,'─'.repeat(width),width,c.border)
      let bx=2
      const control=(label:string,fn:()=>void,primary=false)=>{if(bx+label.length+3<=width)bx+=button(bx,y,label,fn,primary)+1}
      control(width>=70?'[F5] New research panel':'New panel',()=>scopeForm(),true)
      control(width>=70?'[F6] Research spaces':'Spaces',panelChooser)
      control(width>=70?'[F7] Approvals':'Approvals',()=>void action(attention))
      y++
      frame.text(0,y++,'─'.repeat(width),width,c.border)

      type Box={x:number;w:number;y:number;bottom:number}
      const top=y+1,floor=height-2

      /** Who is working, and the one control that starts another. */
      const liveAgents=(box:Box)=>{let ay=box.y
        frame.text(box.x,ay,`LIVE AGENTS (${active.length}/4 ACTIVE)`,box.w,c.bold+c.ink);ay+=2
        if(!active.length)frame.text(box.x,ay++,'No agents running.',box.w,c.muted)
        else for(const agent of active){if(ay>=box.bottom-1)break
          const state=agentState(agent),selected=hit({x:box.x-1,y:ay,w:box.w+1,h:1},()=>focusAgent(agent))
          frame.text(box.x,ay,activityGlyph(state),1,toneColor[activityTone[state]])
          frame.text(box.x+2,ay++,`${agent.label} : ${activityLabels[state]}`,box.w-2,selected?c.chip+c.ink:agent.stoppage?c.red:c.ink)
          const under=agent.stoppage?agent.stoppage.reason:panels.find(item=>item.id===agent.panelId)?.name??''
          if(ay<box.bottom-1&&under)frame.text(box.x+2,ay++,under,box.w-2,agent.stoppage?c.red:c.muted)
        }
        if(ay<box.bottom-1){ay++
          const deploy=hit({x:box.x-1,y:ay,w:box.w+1,h:1},()=>{const first=panels[0];if(!first)scopeForm();else{selectedPanel=first.id;view='Agents';void refresh();addAgent()}})
          frame.text(box.x,ay++,'[+] Deploy agent',box.w,deploy?c.chip+c.ink:c.accent)
        }
        return ay}

      /** Where things stand, and anything that was left unfinished. */
      const workspace=(box:Box)=>{let wy=box.y
        frame.text(box.x,wy,'WORKSPACE',box.w,c.bold+c.ink);wy+=2
        const say=(text:string,color=c.muted)=>{for(const line of wrap(text,box.w))if(wy<box.bottom-1)frame.text(box.x,wy++,line,box.w,color)}
        if(!panels.length){say('Your workspace is quiet. Open a research space to start an agent.');wy++
          say(width>=70?'Press F5, or select New research panel, to create one.':'Select New panel to create one.')}
        else if(!active.length)say(`No agents are running. ${totals.open} lead${totals.open===1?'':'s'} open across ${panels.length} space${panels.length===1?'':'s'}.`)
        else say(`${active.length} agent${active.length===1?'':'s'} working. ${totals.open} lead${totals.open===1?'':'s'} open, ${totals.findings} finding${totals.findings===1?'':'s'} confirmed.`)
        if(stale.length&&wy<box.bottom-2){
          wy++
          frame.text(box.x,wy++,'LEFT IN THE MIDDLE',box.w,c.bold+c.gold)
          for(const item of stale.slice(0,3)){if(wy>=box.bottom-1)break
            const chosen=hit({x:box.x-1,y:wy,w:box.w+1,h:1},()=>select(item.panelId))
            frame.text(box.x,wy++,`${item.panelName} · quiet ${item.days}d`,box.w,chosen?c.chip+c.ink:c.gold)
            for(const line of wrap(item.text,box.w-2).slice(0,2))if(wy<box.bottom-1)frame.text(box.x+2,wy++,line,box.w-2,c.muted)
          }
        }
        return wy}

      /** Where the research lives, each space with what it holds. */
      const researchSpaces=(box:Box)=>{let ry=box.y
        frame.text(box.x,ry,`RESEARCH SPACES (${panels.length})`,box.w,c.bold+c.ink);ry+=2
        if(!panels.length)frame.text(box.x,ry++,'None yet.',box.w,c.muted)
        // Walk the panels, not the evidence counts: a space with nothing recorded in it yet still has to be listed.
        else for(const space of panels){if(ry>=box.bottom-1)break
          const id=space.id,name=space.name
          const item=(investigation?.counts??[]).find((entry:any)=>entry.panelId===id)
          const open=item?Math.max(0,item.total-item.closed-item.findings):0,findings=item?.findings??0
          const current=id===selectedPanel,selected=hit({x:box.x-1,y:ry,w:box.w+1,h:1},()=>select(id))
          const quiet=stale.find(entry=>entry.panelId===id)
          frame.text(box.x,ry,current?'◆':'■',1,quiet?c.gold:current?c.accent:c.muted)
          const counts=` [${open} lead${open===1?'':'s'}, ${findings} finding${findings===1?'':'s'}]`
          const room=box.w-2
          frame.text(box.x+2,ry++,(name.length+counts.length>room?name.slice(0,Math.max(1,room-counts.length-1))+'…':name)+counts,room,
            selected?c.chip+c.ink:current?c.bold+c.ink:c.ink)
        }
        if(ry<box.bottom-1){ry++
          const add=hit({x:box.x-1,y:ry,w:box.w+1,h:1},()=>scopeForm())
          frame.text(box.x,ry++,'[+] Add space',box.w,add?c.chip+c.ink:c.accent)
        }
        return ry}

      // Three columns where they fit; otherwise the sections stack in order of what you most need to see.
      const columns=width>=108?3:width>=72?2:1
      const columnW=Math.floor(width/columns)
      const box=(index:number,startY=top):Box=>({x:index*columnW+2,w:(index===columns-1?width:(index+1)*columnW-1)-(index*columnW+2)-1,y:startY,bottom:floor})
      for(let index=1;index<columns;index++)for(let row=y;row<floor;row++)frame.text(index*columnW,row,'│',1,c.border)

      if(columns===3){liveAgents(box(0));workspace(box(1));researchSpaces(box(2))}
      else if(columns===2){
        // What needs you goes above where the research lives; who is working keeps its own column.
        liveAgents(box(0))
        researchSpaces({...box(1),y:workspace(box(1))+1})
      }
      else{
        let next=workspace(box(0))+1
        next=liveAgents({...box(0),y:next})+1
        researchSpaces({...box(0),y:next})
      }
    }else if(!panel){frame.text(area.x,area.y,'Open a research space or select New panel.',area.w,c.muted)}
    else if(view==='Agents'){
      const agents=visible()
      if(!agents.length){frame.text(area.x+2,area.y+1,'No agent terminals yet.',area.w-4,c.ink);frame.text(area.x+2,area.y+3,'Create a session to add a terminal pane here. Up to four agents total.',area.w-4,c.muted);button(area.x+2,area.y+5,'New session',addAgent,true)}
      else{
        // One pane visible at a time, always the full centre area — the other agents are reached through ‹ › on the title bar or the right-side agent list. The paging number shows where you are in the stack.
        paneIndex=Math.max(0,Math.min(paneIndex,agents.length-1))
        const agent=agents[paneIndex]!,index=paneIndex,r={...area},state=agentState(agent),pane=screens.get(agent.id),content={x:r.x+1,y:r.y+1,w:Math.max(1,r.w-2),h:Math.max(1,r.h-3)}
        const broken=state==='limit'||state==='stopped'
        const titleText=`${activityGlyph(state)} ${agent.label} / ${agent.parent?'Parent':'Child'}`
        frame.box(r,titleText,true,broken?c.red:c.accent)
        // Prev / Next navigation sits at the right edge of the title bar when there is more than one agent to walk through.
        if(agents.length>1){
          const nav=` ‹ ${paneIndex+1}/${agents.length} › `,nx=r.x+r.w-nav.length-1
          frame.text(nx,r.y,nav,nav.length,c.chip+c.bold+c.accent)
          const prev=()=>{paneIndex=(paneIndex-1+agents.length)%agents.length;nativeInput=false;mark()}
          const next=()=>{paneIndex=(paneIndex+1)%agents.length;nativeInput=false;mark()}
          hit({x:nx,y:r.y,w:3,h:1},prev)
          hit({x:nx+nav.length-3,y:r.y,w:3,h:1},next)
        }
        if(pane){ensurePane(agent,pane,content.w,content.h)
          if(pane.error){wrap(pane.error,Math.max(10,content.w-2)).slice(0,Math.max(1,content.h-2)).forEach((line,i)=>frame.text(content.x+1,content.y+i,line,content.w-2,c.red));button(content.x+1,content.y+content.h-1,'Retry pane',()=>void retryPane(agent,pane),true)}
          else{pane.screen.draw(frame,content,pane.scroll);regions.push({agent,rect:content,index});hit(content,()=>{nativeInput=true;mark()})
            if(nativeInput&&pane.owned&&pane.screen.cursorVisible&&!pane.scroll&&!menu&&!form){const buffer=pane.screen.terminal.buffer.active;cursor=`\x1b[${content.y+Math.min(content.h-1,buffer.cursorY)+1};${content.x+Math.min(content.w-1,buffer.cursorX)+1}H\x1b[?25h`}
          }
        }
        // The status line reads state first, colored by what it means, then which CLI and model it is.
        const status=agent.modelSelectionRequired?'Confirm model':broken?activityLabels[state]:agent.readinessReason??activityLabels[state]
        frame.text(r.x+1,r.y+r.h-2,'●',1,agent.modelSelectionRequired?c.gold:toneColor[activityTone[state]])
        frame.text(r.x+3,r.y+r.h-2,status,r.w-4,broken?c.red:state==='approval'||state==='question'||agent.modelSelectionRequired?c.gold:c.ink)
        frame.text(r.x+3+status.length,r.y+r.h-2,` · ${agentDetails[agent.kind].name}${agent.model?' · '+agent.model:''}${pane?.attaching?' · connecting':''}`,Math.max(0,r.w-4-status.length),c.muted)
      }
    }else if(view==='Scope'){
      const scope=panel.scopeHistory[0],type=`Type of security research: ${researchLabels[panel.type]}`,text=scope?(panel.type==='web'?[type,`Target: ${scope.targetName}`,`Authorized targets: ${parseWebTargets(scope.webTargets).targets.map(item=>item.text).join(', ')}`,`Rules of engagement: ${scope.roeReference?scope.roeReference+(/^https?:\/\//i.test(scope.roeReference)?' (link, agents read it before testing)':' (file, its text is saved)'):'written in the scope'}`,`Access: ${scope.accessMode==='read_write'?'State-changing tests allowed':'Read-only testing (no state changes)'}`,`Workspace: ${scope.workspacePath}`,`Restrictions: ${scope.restrictions||'None added'}`,'Kraflr shows these targets and rules to every agent; it cannot stop an agent’s own tools from reaching a host.','Changes to scope stop this panel’s earlier-scope agents.']:[type,`Target: ${scope.targetName}`,`Source: ${scope.repository||scope.repositoryDiscovery}`,`Workspace: ${scope.workspacePath}`,`Access: ${accessLabels[scope.accessMode]}`,`Restrictions: ${scope.restrictions||'None added'}`,`Prepared source: ${panel.checkout?.path??(agentClones(scope)?'Not registered yet; the agent clones it into '+scope.sourceFolder:'Prepared before agent launch')}`,`Recorded commit: ${panel.checkout?.commit??'Automatic'}`,`Source rules: set by Kraflr and given to every agent (${agentClones(scope)?'clone in pieces, ':''}review git history). Select Source rules to read them.`,'Changes to scope stop this panel’s earlier-scope agents.']):['No scope saved. Select Edit scope.']
      let y=area.y;for(const line of wrap(text.join('\n\n'),area.w))if(y<height-3)frame.text(area.x,y++,line,area.w)
    }else if(view==='Journal'){
      // Organised rather than listed: grouped under the day the work happened, with the kind, the record and its author in
      // fixed columns, so the shape of an investigation is readable down the page without opening anything.
      frame.text(area.x,area.y,'Research journal',area.w,c.bold+c.accent)
      // The counts read as a legend, each with the glyph used in the rows below, so the two can be matched at a glance.
      const kinds=journal?journalTypes.filter(type=>journal!.counts[type]):[]
      if(kinds.length){
        let lx=area.x
        for(const type of kinds){
          const chip=`${journalGlyph(type)} ${journal!.counts[type]} ${journalShort(type,journal!.counts[type])}`
          if(lx+chip.length>area.x+area.w-2)break
          frame.text(lx,area.y+1,chip,chip.length,c.muted)
          lx+=chip.length+2
        }
      }
      else frame.text(area.x,area.y+1,'Nothing recorded yet. Agents write here with `kraflr agent note <type>` as they work.',area.w,c.muted)

      let y=area.y+3
      if(!journal?.records.length){
        for(const line of wrap('A record is one step of the method: what the application is, what was seen, what did not fit, the claim being tested, the test and its result, and why work stopped. Nothing here means the agents are working from the conversation alone, which is what this tab exists to show you.',area.w))if(y<height-3)frame.text(area.x,y++,line,area.w,c.muted)
      }
      else{
        // Column geometry, computed once: kind, then the record's own summary, then who wrote it on the right.
        const kindX=area.x+8
        const kindWidth=Math.max(...journalTypes.map(type=>journalLabels[type].length))
        const authorWidth=Math.min(26,Math.max(12,Math.floor(area.w*0.22)))
        const summaryX=kindX+kindWidth+2
        const summaryWidth=Math.max(12,area.w-(summaryX-area.x)-authorWidth-3)
        let currentDay=''
        for(const[index,record]of journal.records.entries()){
          if(y>=height-3)break
          const day=dayLabel(record.createdAt)
          if(day!==currentDay){
            if(y+2>=height-3)break
            if(currentDay)y++
            currentDay=day
            frame.text(area.x,y,day.toUpperCase(),area.w,c.bold+c.border)
            frame.text(area.x+day.length+2,y++,'─'.repeat(Math.max(0,area.w-day.length-5)),area.w,c.border)
          }
          const selected=hit({x:area.x,y,w:Math.max(10,area.w-2),h:1},()=>{listIndex=index;showJournalRecord(record)})
          const here=selected||listIndex===index
          frame.text(area.x,y,clockTime(record.createdAt),5,c.border)
          frame.text(area.x+6,y,journalGlyph(record.type),1,here?c.ink:c.accent)
          frame.text(kindX,y,journalLabels[record.type],kindWidth,here?c.chip+c.ink:c.muted)
          frame.text(summaryX,y,journalSummary(record),summaryWidth,here?c.chip+c.ink:c.ink)
          const by=`${record.agentLabel}${record.model?' · '+record.model:''}`
          frame.text(area.x+area.w-1-Math.min(by.length,authorWidth),y++,by,Math.min(by.length,authorWidth),c.muted)
        }
      }
    }else if(view==='Skills'){
      frame.text(area.x,area.y,'Skills',area.w,c.bold+c.accent)
      frame.text(area.x,area.y+1,'Short written instructions you can push into any live agent. They take effect from the agent\'s next turn.',area.w,c.muted)
      let y=area.y+3
      if(!skills.length){frame.text(area.x,y,'No skills found in the library. Add .md files to the data folder\'s skills/ directory.',area.w,c.muted)}
      else for(const skill of skills){if(y>=height-3)break
        const selected=hit({x:area.x,y,w:Math.max(10,area.w-2),h:2},()=>offerSkillInject(skill))
        frame.text(area.x,y,'› '+skill.name,area.w,selected?c.chip+c.ink:c.ink)
        frame.text(area.x+2,y+1,skill.description,area.w-2,c.muted)
        y+=3
      }
    }else if(view==='Agent controls'||view==='Record'||view==='Tools'){
      // Inline tab content: a vertical list of clickable actions in the center. Same actions the popup menus used to carry.
      type TabChoice={label:string;run:()=>void;tone?:Tone}
      let heading='',description='',list:TabChoice[]=[]
      if(view==='Agent controls'){heading='Agent controls';description='Control the agents in this panel. Native /model and permissions are set inside each agent terminal.'
        const stopped=sessions.filter(item=>item.panelId===selectedPanel&&item.stoppage&&(item.state==='running'||item.state==='exited'))
        const liveLocal=sessions.filter(item=>item.panelId===selectedPanel&&item.state==='running'&&!item.stoppage)
        list=[...stopped.map(item=>({label:`${item.label} stopped · hand its saved context to another agent`,tone:'error' as Tone,run:()=>stoppedAgent(item)})),
          ...liveLocal.map(item=>({label:`Focus ${item.label} · ${item.parent?'Parent':'Child'} · ${agentDetails[item.kind].name}`,run:()=>focusedAgentMenu(item)})),
          {label:'Start another agent',run:()=>addAgent()},{label:'Reopen a saved session',run:()=>savedSessions()}]
      }
      else if(view==='Record'){heading='Research record';description='Full captured replies remain saved with their scope revision.'
        list=[...runs.map((run:any)=>({label:`${run.status} · ${run.objective}`,run:()=>action(()=>showRecord(run.id))})),
          {label:'Export saved research brief to workspace',run:()=>action(async()=>{const result=await api(`/api/panels/${selectedPanel}/research-brief/export`,'POST',{});show('Research brief exported',[result.path??JSON.stringify(result)])})},
          {label:'General evidence',run:()=>action(async()=>{const general=await api(`/api/panels/${selectedPanel}/evidence?tag=general`);show('General evidence',general.leads.map((item:any)=>`${item.title}\n${item.path}:${item.startLine}–${item.endLine}`))})}]
      }
      else{heading='Tools';description='Shared by every agent in this panel.'
        list=[...(parent()?[{label:'Kickoff prompt for this scope',run:()=>chooseHuntDepth()}]:[]),
          {label:'Attack-surface map',run:()=>action(mapView)},
          {label:'Tool gateway status (Semgrep, Burp)',run:()=>action(gatewayStatusView)},
          {label:'Set Burp MCP URL',run:()=>action(setBurpUrl)},
]
      }
      frame.text(area.x,area.y,heading,area.w,c.bold+c.accent)
      frame.text(area.x,area.y+1,description,area.w,c.muted)
      let y=area.y+3
      for(const choice of list){if(y>=height-2)break
        const selected=hit({x:area.x,y,w:Math.max(10,area.w-2),h:1},choice.run)
        const tone=choice.tone&&choice.tone!=='info'?toneColor[choice.tone]:undefined
        frame.text(area.x,y,'› '+choice.label,area.w,selected?c.chip+c.ink:tone??c.ink)
        y++
      }
      if(!list.length)frame.text(area.x,area.y+3,'Nothing here yet.',area.w,c.muted)
    }else{
      const items=evidence?.leads??[]
      // One tab for everything: open leads, confirmed Findings and the leads an agent (or the researcher) ruled out. The status chip says which, coloured by meaning: yellow for an open lead, green for a confirmed Finding, red for a killed lead.
      const summary=findingTags.map((tag)=>{const n=items.filter((item:any)=>item.tag===tag).length;return n?`${n} ${tagLabels[tag].toLowerCase()}${n===1?'':'s'}`:''}).filter(Boolean).join(' · ')||'no items yet'
      frame.text(area.x,area.y,`${summary} / select an item for actions`,area.w,c.muted)
      const visibleRows=Math.max(1,Math.floor((area.h-3)/3)),start=Math.max(0,listIndex-visibleRows+1)
      items.slice(start,start+visibleRows).forEach((lead:any,index:number)=>{const y=area.y+2+index*3,selected=hit({x:area.x,y,w:area.w,h:2},()=>{listIndex=start+index;leadActions()}),current=start+index===listIndex
        const path=`${lead.path}:${lead.startLine}–${lead.endLine}`
        const tag:EvidenceTag=lead.tag,chip=`${tagGlyph[tag]} ${tagLabels[tag]}`
        frame.text(area.x,y,`${current?'›':' '} ${chip}`,chip.length+3,tagColor(tag))
        const titleX=area.x+chip.length+4
        frame.text(titleX,y,lead.title,Math.max(0,area.w-chip.length-5),selected?c.chip+c.ink:current?c.bold+c.ink:c.ink)
        // Severity sits to the right of the title, colour cued to urgency: red critical, gold high, ink medium, muted low.
        const severity:Severity|undefined=lead.severity
        if(tag==='finding'&&severity){const sevText=`[${severityLabels[severity].toUpperCase()}]`,sevX=Math.max(titleX+lead.title.length+2,area.x+area.w-sevText.length-1)
          const sevColor=severity==='critical'?c.red:severity==='high'?c.gold:severity==='medium'?c.ink:c.muted
          frame.text(sevX,y,sevText,sevText.length,c.bold+sevColor)}
        frame.text(area.x+2,y+1,path,area.w-2,c.muted)})
      if(!items.length)frame.text(area.x,area.y+3,'No items in this category yet. Open leads, killed leads and confirmed Findings will all appear here.',area.w,c.muted)
    }
    frame.text(0,height-1,Date.now()<noticeUntil?notice:busy?`${orbit()} Working…`:nativeInput?'Typing into agent / click a tab or Workspace controls to navigate':'Click a control, or Tab to it and select with Enter.',width,Date.now()<noticeUntil?toneColor[noticeTone]:busy?c.gold:c.muted)
    // Which build you are looking at, on the workspace screen only, where there is room for it.
    if(view==='Investigation'&&kraflrVersion&&width>=70){const stamp=`kraflr v${kraflrVersion}`;frame.text(width-stamp.length-1,height-1,stamp,stamp.length,c.border)}
    if(menu){hits=[];const banner=menu.banner,bn=banner?2:0,mw=Math.min(width-4,105),body=wrap(menu.lines.join('\n'),mw-6),mh=Math.min(height-3,Math.max(10+bn,Math.min(body.length,Math.max(12,height-18))+bn+Math.min(menu.choices.length,7)+5)),r={x:Math.floor((width-mw)/2),y:Math.floor((height-mh)/2),w:mw,h:mh};fill(frame,r);frame.box(r,menu.title,true,banner&&banner.tone!=='info'?toneColor[banner.tone]:c.accent)
      // The banner is the one line to read first: red for an error, yellow while something is in progress, green for a pass.
      if(banner)frame.text(r.x+2,r.y+2,banner.text,r.w-4,c.bold+toneColor[banner.tone])
      const choiceCount=Math.min(7,menu.choices.length),bodyCount=mh-choiceCount-4-bn;menu.scroll=Math.min(menu.scroll,Math.max(0,body.length-bodyCount));body.slice(menu.scroll,menu.scroll+bodyCount).forEach((line,index)=>frame.text(r.x+2,r.y+2+bn+index,line,r.w-4,c.muted))
      if(body.length>bodyCount){frame.text(r.x+r.w-4,r.y+1+bn,'↑',1,c.accent);hit({x:r.x+r.w-5,y:r.y+1+bn,w:3,h:1},()=>{menu!.scroll=Math.max(0,menu!.scroll-5);mark()});frame.text(r.x+r.w-4,r.y+bn+bodyCount+1,'↓',1,c.accent);hit({x:r.x+r.w-5,y:r.y+bn+bodyCount+1,w:3,h:1},()=>{menu!.scroll+=5;mark()})}
      const start=Math.max(0,menu.selected-choiceCount+1);menu.choices.slice(start,start+choiceCount).forEach((choice,index)=>{const y=r.y+r.h-choiceCount-1+index,current=start+index===menu!.selected,tone=choice.tone&&choice.tone!=='info'?toneColor[choice.tone]:undefined;frame.text(r.x+2,y,`${current?'›':' '} ${choice.label}`,r.w-4,current?c.chip+c.bold+(tone??c.accent):tone??c.ink);hit({x:r.x+1,y,w:r.w-2,h:1},()=>{menu!.selected=start+index;invoke(choice)})})
    }
    if(form){hits=[];const mw=Math.min(width-4,105),errors=formError?wrap(formError,mw-6).slice(0,3):[],mh=Math.min(height-3,form.fields.length*3+7+errors.length),r={x:Math.floor((width-mw)/2),y:Math.floor((height-mh)/2),w:mw,h:mh};fill(frame,r);frame.box(r,form.title,true,errors.length?c.red:c.accent)
      const count=Math.max(1,Math.floor((mh-7-errors.length)/3)),start=Math.max(0,Math.min(form.fields.length-count,Math.min(form.selected,form.fields.length-1)-count+1))
      form.fields.slice(start,start+count).forEach((field,index)=>{const y=r.y+2+index*3,selected=start+index===form!.selected,pos=field.cursor??Array.from(field.value).length,chars=Array.from(field.value),offset=Math.max(0,pos-(r.w-10)),value=field.options?'‹ '+field.value+' ›':chars.slice(offset,pos).join('')+(selected?'▏':'')+chars.slice(pos).join('');frame.text(r.x+2,y,field.label,r.w-4,c.muted);frame.text(r.x+2,y+1,`${selected?'›':' '} ${value}`,r.w-4,selected?c.bold+c.accent:c.ink);hit({x:r.x+1,y,w:r.w-2,h:2},()=>{form!.selected=start+index;if(field.options)cycle(field);mark()})})
      errors.forEach((line,index)=>frame.text(r.x+2,r.y+r.h-4-errors.length+index,line,r.w-4,c.red))
      const y=r.y+r.h-3,n=form.fields.length
      let bx=r.x+2
      const formButton=(label:string,selected:number,fn:()=>void)=>{const text=` ${label} `;frame.text(bx,y,text,text.length,form!.selected===selected?'\x1b[7m'+c.accent:c.chip+c.ink);hit({x:bx,y,w:text.length,h:1},fn);bx+=text.length+2}
      formButton(busy?'Working…':form.title==='Start a native agent'?'Create session':form.title==='New research panel'?'Create panel':form.title.startsWith('Send ')?'Send':'Save',n,submitForm)
      formButton('Cancel',n+1,()=>{form=undefined;formError='';mark()})
      if(formError&&selectedPanel)formButton('Edit scope',n+2,()=>scopeForm(true))
    }
    const output=frame.ansi(previousFrame)+(cursor||'\x1b[?25l');previousFrame=frame;if(output)process.stdout.write(output,()=>{drawing=false;if(dirty)mark()});else drawing=false
  }
  function fill(frame:Frame,r:Rect){for(let y=r.y;y<r.y+r.h;y++)frame.text(r.x,y,' '.repeat(r.w),r.w)}
  let resolveDone:()=>void=()=>{}
  const done=new Promise<void>(resolve=>{resolveDone=resolve})
  function finish(){if(ended)return;ended=true;clearTimeout(escapeTimer);clearTimeout(paintTimer);process.stdin.off('data',data);process.stdin.setRawMode(false);process.stdin.pause();process.stdout.write('\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l'+terminalBackground.restore(hostBackground));resolveDone()}
  process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');process.stdin.resume();process.stdin.on('data',data)
  process.stdout.write(terminalBackground.query)
  let backgroundTimer:ReturnType<typeof setTimeout>|undefined
  await Promise.race([backgroundReady,new Promise<void>(resolve=>{backgroundTimer=setTimeout(resolve,180)})]);clearTimeout(backgroundTimer);waitingForBackground=false
  process.stdout.write(terminalBackground.enter+'\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[?25l')
  process.stdout.on('resize',mark);process.once('SIGTERM',finish)
  const drawingTimer=setInterval(()=>{dirty=true;render()},140),refreshTimer=setInterval(()=>void refresh(),1500)
  try{await refresh();render();await done}finally{clearInterval(drawingTimer);clearInterval(refreshTimer);process.stdout.off('resize',mark);process.off('SIGTERM',finish);finish();for(const pane of screens.values())pane.screen.dispose();rpc.close()}
}
