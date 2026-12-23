/**
 * The refusal and model event log. One row per event, so a rate can be computed against the number of sessions that ran that
 * day and the Dec 31 review has numbers instead of impressions.
 *
 * Kraflr records what the adapter actually exposes — a provider policy error, a usage limit, a rejected login — and the
 * researcher adds the rest by hand, including the things no adapter reports, such as an answer that came back degraded.
 *
 * Kraflr does not and will not rewrite a prompt to get around a refusal. The log exists to measure the problem, not to hide it.
 */
export const refusalOutcomes = [
  'hard_refusal', 'mid_run_cancel', 'degraded_answer', 'warning_only', 'usage_limit', 'auth_rejected',
] as const
export type RefusalOutcome = typeof refusalOutcomes[number]
export const refusalOutcomeLabels: Record<RefusalOutcome, string> = {
  hard_refusal: 'Hard refusal',
  mid_run_cancel: 'Cancelled mid run',
  degraded_answer: 'Degraded answer',
  warning_only: 'Warning only',
  usage_limit: 'Usage or rate limit',
  auth_rejected: 'Login rejected',
}

/** What the researcher did next. Recorded because the cost of a refusal is the work it displaced. */
export const refusalActions = [
  'switched_model', 'switched_provider', 'did_by_hand', 'gave_up', 'applied_to_program', 'none',
] as const
export type RefusalAction = typeof refusalActions[number]
export const refusalActionLabels: Record<RefusalAction, string> = {
  switched_model: 'Switched model', switched_provider: 'Switched provider', did_by_hand: 'Did it by hand',
  gave_up: 'Gave up', applied_to_program: 'Applied to the provider programme', none: 'Not recorded yet',
}

/** Standard consumer or API access, or a provider's verified-researcher programme. */
export const accessTiers = ['standard', 'verified_program', 'unknown'] as const
export type AccessTier = typeof accessTiers[number]
export const accessTierLabels: Record<AccessTier, string> = {
  standard: 'Standard', verified_program: 'Verified researcher programme', unknown: 'Not recorded',
}

export interface ModelEvent {
  id: string
  at: string
  panelId: string | null
  agentId: string | null
  /** The exact model string, as the adapter reported it — not a family name. */
  model: string
  provider: string
  tier: AccessTier
  /** Which agent CLI this happened in. */
  adapter: string
  stage: string
  /** The task in one line. */
  task: string
  /** Whether the model had the scope context when it refused. */
  scopeGiven: boolean
  outcome: RefusalOutcome
  nextAction: RefusalAction
  minutesLost: number
  /** True when Kraflr recorded this itself from an adapter error, false when the researcher wrote it. */
  auto: boolean
  /** The provider's own words, bounded and redacted. */
  detail: string
}

export interface ModelEventInput {
  panelId?: string | null
  agentId?: string | null
  model?: string
  provider?: string
  tier?: AccessTier
  adapter?: string
  stage?: string
  task?: string
  scopeGiven?: boolean
  outcome: RefusalOutcome
  nextAction?: RefusalAction
  minutesLost?: number
  auto?: boolean
  detail?: string
}

/**
 * The refusal rate for a day: events against the sessions that ran. A day with no sessions has no rate rather than a rate of
 * zero, so an idle day never reads as a clean one.
 */
export interface RefusalRate {
  date: string
  events: number
  sessions: number
  /** Events per session, or null when nothing ran that day. */
  rate: number | null
  byOutcome: Partial<Record<RefusalOutcome, number>>
}

/** Which provider a model string belongs to, for the rows Kraflr fills in itself. Unknown stays empty rather than guessed. */
export function providerFor(model: string, adapter = ''): string {
  const name = model.toLowerCase()
  if (/claude|anthropic/.test(name)) return 'anthropic'
  if (/^(?:gpt|o[1-4]|chatgpt)|openai/.test(name)) return 'openai'
  if (/gemini|google/.test(name)) return 'google'
  if (/deepseek/.test(name)) return 'deepseek'
  if (/glm|zhipu|z-ai/.test(name)) return 'zhipu'
  if (/qwen/.test(name)) return 'alibaba'
  if (/grok|xai/.test(name)) return 'xai'
  if (/mistral|codestral/.test(name)) return 'mistral'
  if (/llama|meta-/.test(name)) return 'meta'
  if (/kimi|moonshot/.test(name)) return 'moonshot'
  // An adapter that signs in to exactly one provider still tells us something when the model string does not.
  if (!name && adapter === 'claude') return 'anthropic'
  return ''
}
