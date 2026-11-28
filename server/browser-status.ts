import { createBrowserBridge } from './browser-bridge.ts'
import type { BrowserTab } from '../shared/browser-bridge.ts'

export interface BrowserStatus {
  configured: boolean
  url?: string
  connected?: boolean
  tabs?: number
  reason?: string
}

/**
 * Live check of the researcher's browser CDP endpoint, independent of any running agent.
 * Lists tabs (which doubles as a reachability test) and never opens a WebSocket on this call.
 */
export async function checkBrowserStatus(url: string | undefined): Promise<BrowserStatus> {
  if (!url?.trim()) return { configured: false }
  const bridge = createBrowserBridge(url.trim())
  try {
    const tabs: BrowserTab[] = await bridge.listTabs()
    return { configured: true, url, connected: true, tabs: tabs.length }
  } catch (error) {
    return { configured: true, url, connected: false, reason: error instanceof Error ? error.message : 'unreachable' }
  }
}
