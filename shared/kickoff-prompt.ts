import { accessLabels, researchLabels } from './research.ts'
import type { PanelDetail } from './research.ts'
import { proofCeilingFrom, proofCeilingSaid } from './journal.ts'
import { parseWebTargets } from './web-scope.ts'
import { agentClones } from './source-acquisition.ts'

const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit).trimEnd() + '…' : text

export type HuntDepth = 'quick' | 'standard' | 'deep'
export const huntDepths: { value: HuntDepth; label: string; description: string }[] = [
  { value: 'quick', label: 'Quick', description: 'One agent, no delegation, ~15 minutes on the highest-value spots only.' },
  { value: 'standard', label: 'Standard', description: 'The default: works alone and freely, delegates to a Child only when that clearly saves time.' },
  { value: 'deep', label: 'Deep', description: 'Exhaustive coverage, delegates to a Child freely, challenges and hunts variants as it goes.' },
]

/**
 * How thoroughly to hunt, in a clause for each research type. Only this part of the prompt changes between depths; the
 * objective, the scope, the proof level and the method stay the same.
 *
 * Depth narrows the ground covered. It never narrows the method: the record gates apply at every depth, so a quick pass
 * profiles a smaller surface rather than skipping the profile and meeting a refusal on its first experiment.
 */
function depthClause(depth: HuntDepth, type: 'web' | 'source'): string {
  if (depth === 'quick') return `Work alone for this pass — do not start a Child. Time-box yourself to about 15 minutes and narrow the ground to the highest-value spots (${type === 'web' ? 'auth, access control, obvious injection points, exposed admin/debug endpoints' : 'auth, input handling, known-dangerous sinks'}) rather than covering everything. Narrow what you cover, not how you work: a short profile of the surface you chose still comes before the first test.`
  if (depth === 'deep') return `${type === 'web' ? 'Go exhaustive: cover every authorized target you can enumerate, not just the obvious ones.' : 'Read exhaustively, not just the obvious entry points.'} Delegate freely — hand a Child ${type === 'web' ? 'parallel ground' : 'whole modules or directories to review in parallel'} whenever it would save time (\`kraflr agent send\`), and challenge or hunt variants of what you find as you go rather than waiting.`
  return 'Use a Child only if it clearly saves time (`kraflr agent send`).'
}

/** How far back to read, by depth. Every depth reads history; a deeper pass goes further and chases more variants. */
function historyClause(depth: HuntDepth): string {
  if (depth === 'quick') return 'History: fetch the last 3 months, read the latest security fixes on your one surface and check the code beside each for the same mistake.'
  if (depth === 'deep') return 'History: fetch the last 3 years, patch-diff every security fix on the surfaces you cover, hunt each mistake across the tree (fetching folders as that leads), and check whether each fix is complete.'
  return 'History: fetch the last year, patch-diff the security fixes on your surfaces, and look for the same mistake in sibling code and for fixes that guard one caller but not another.'
}

/** What the saved scope and the panel setting allow, said as the ceiling the experiment gate will hold you to. */
function proofLine(panel: PanelDetail): string {
  const ceiling = proofCeilingFrom(panel.scopeHistory[0]?.accessMode, panel.proofLevel)
  return `Proof level ${ceiling}: ${proofCeilingSaid[ceiling]}. Kraflr refuses an experiment recorded above this level. If a claim cannot be settled within it, say what you want to run and why the smaller test does not separate the explanations, and I will decide whether to raise it — that request is the right move, not a failure.`
}

/**
 * The first action, the loop and the record types, in the order the method runs them. The research pack says all of this at
 * length; this is the short form, in the objective itself, because the objective is the one thing an agent is certain to read
 * on turn one — and an objective that only says "find bugs" is read as permission to start spraying payloads.
 */
function methodClause(type: 'web' | 'source'): string[] {
  const testing = type === 'web' ? 'testing' : 'reading'
  return [
    'Run `kraflr agent state` before anything else. It is the compiled record of this investigation — the stage, the proof level, what is already known, which hypotheses are open and what the record says to do next. Your conversation is not that record, and a later session will have only what you wrote down.',
    '',
    `Understand the application before ${testing} it: what it is for, who uses it, what it trusts, where data enters and where authority lives. Record it with \`kraflr agent note application_profile\`, marking every statement \`--fact\`, \`--inference\` or \`--unknown\` — an unknown is a real answer. Kraflr refuses an experiment on something no profile describes.`,
    '',
    'Then work the loop, recording each step as you reach it: `note observation` for what you actually saw · `note anomaly` for something your model of the application does not explain, with at least two explanations before you pick one · `note hypothesis` for a claim that could be false, with its alternatives, what you expect under each, and the smallest test that separates them · `note experiment --hypothesis hyp-… --proof-level N` for what the test returned. Move the stage as the work moves (`kraflr agent stage <STAGE> --reason "…"`); going back a stage when the evidence does not hold is expected, not a setback.',
    '',
    'Keep the coverage ledger as you go: when you finish with a surface, record what you assessed and how it came out — `kraflr agent coverage --surface "…" --risk "…" --outcome ruled_out|proof_gap|needs_follow_up|confirmed|not_applicable`. `ruled_out` needs the named control; if you could not name one, it is a `proof_gap`, not a clear. This is what lets the record say a surface was reviewed and cleared rather than merely never mentioned, and it is where the next session sees what is still open.',
  ]
}

/** Leads, findings and the two-step closure: how a hypothesis becomes something I act on, and how a thread is put down. */
function leadClause(pathExample: string): string {
  return `Record a lead the moment you have one with \`kraflr agent lead\` (${pathExample}) — every lead takes \`--plain\` (what might be wrong, in plain English a non-expert can follow) and \`--why\` (the technical detail), proven as far as you can. Move a lead to Findings with \`kraflr agent confirm --severity critical|high|medium|low\` only when you reproduced it with a control case; I decide on the rest. To put down a thread your own tests ruled out, record a closure checkpoint first (\`kraflr agent checkpoint --purpose closure --stop-reason …\`), then \`kraflr agent kill\`; that records a request and the lead stays open until I agree. If you investigated a lead but could neither confirm it nor name the control that rules it out, record a proof gap (\`kraflr agent note proof_gap\`) and leave it open — that is the honest outcome, not a reason to go quiet; missing information (a tenant you could not reach, a caller you could not find) is a gap, never proof of safety. No area is "hardened", "exhausted" or "not exploitable" without a checkpoint behind it — payloads that failed are evidence about those payloads and nothing else.`
}

/**
 * The objective Kraflr offers the Parent once a scope is saved and the first agent is running. It is built from the scope,
 * written for the type of security research, and it states the method it expects: read the state, profile the application,
 * then observation → anomaly → hypothesis → experiment, at the proof level the scope allows.
 *
 * Hunt depth controls only how thoroughly and how freely it delegates — "standard" is the default: works alone and freely,
 * records as it goes, and uses a Child only when that saves time.
 */
export function kickoffPrompt(panel: PanelDetail, depth: HuntDepth = 'standard'): string {
  const scope = panel.scopeHistory[0]
  if (!scope) return 'Save a research scope first; the research prompt is built from it.'
  const target = scope.targetName || panel.name
  const restrictions = scope.restrictions.trim()
  if (panel.type === 'web') {
    const targets = parseWebTargets(scope.webTargets).targets.map((item) => item.text)
    const reference = scope.roeReference.trim()
    const rules = scope.notes.trim()
      ? clip(scope.notes.trim().replace(/\s+/g, ' '), 700) + (reference ? ` (source: ${reference})` : '')
      : `published at ${reference}; read it before you send anything`
    return [
      `Research objective: test ${target} (${researchLabels.web}, scope revision ${scope.version}).`,
      '',
      `Authorized targets: ${targets.join(', ') || 'none saved'}. Nothing else is in scope.`,
      `Rules of engagement: ${rules}`,
      `Access: ${scope.accessMode === 'read_write' ? 'state-changing tests allowed where the rules allow them' : 'read-only testing (GET, HEAD, OPTIONS)'}.${restrictions ? ' Restrictions: ' + clip(restrictions, 400) : ''}`,
      proofLine(panel),
      '',
      ...methodClause('web'),
      '',
      leadClause('path is the endpoint, e.g. "POST /api/export"'),
      '',
      `Work freely with any tool (curl, nmap, ffuf, your own scripts). Check your tools for a \`kraflr\` MCP server and call \`burp_status\`; if Burp is connected, prefer its request tools over plain curl. Read \`kraflr agent map\` first, extend it if thin. ${depthClause(depth, 'web')} Stay non-destructive: no DoS, brute force, mass extraction or changes to real user data.`,
    ].join('\n')
  }
  const source = scope.repository ? `${scope.repository}${scope.revision ? ' @ ' + scope.revision : ''}` : 'a repository that still needs to be found'
  return [
    `Research objective: review ${target} (${researchLabels.source}, scope revision ${scope.version}).`,
    '',
    agentClones(scope)
      ? `Source: ${source}. Fetch it yourself, in pieces, into ${scope.sourceFolder}: follow "Getting the source" in your instructions and the kraflr-source-review skill, then run \`kraflr agent source register\`. Never download the whole repository at once; widen only where the code leads.`
      : `Source: ${source}. Kraflr prepares the checkout; inspect only that checkout.`,
    `Access: ${accessLabels[scope.accessMode].toLowerCase()}.${restrictions ? ' Restrictions: ' + clip(restrictions, 400) : ''}`,
    proofLine(panel),
    ...(scope.repositoryMode === 'discover' ? ['', `The official repository is not confirmed yet: find it first (${clip(scope.repositoryDiscovery.trim() || 'use the target name', 300)}) and return a repositorySuggestion for me to review before any analysis.`] : []),
    '',
    ...methodClause('source'),
    '',
    `${historyClause(depth)} Record it with \`kraflr agent note history_review --commits "…" --looked-for "…" --found "…"\`; Kraflr refuses leads and experiments until you have.`,
    '',
    leadClause('exact file and lines'),
    '',
    `Read \`kraflr agent map\` first (it may already hold a Semgrep pass — treat hits as reachability questions, not findings); extend it if thin. ${depthClause(depth, 'source')}`,
  ].join('\n')
}
