/**
 * Chrome DevTools Protocol bridge: the researcher opens their own Chrome (or Edge / Brave) with
 * `--remote-debugging-port=9222`, and Kraflr connects to that port over CDP so an agent can read the
 * tabs the researcher has open, see the request/response of a URL that app actually hits, and fire a
 * fetch() in a tab's own JavaScript context so authenticated calls reuse the researcher's own signed-in
 * cookies without ever leaving the researcher's browser. No credentials are copied anywhere.
 */

/** Minimal tab shape as returned by `/json/list`. */
export interface BrowserTab {
  id: string
  title: string
  url: string
  /** 'page', 'iframe', 'background_page', 'service_worker', etc. Kraflr only exposes `page`. */
  type: string
  webSocketDebuggerUrl?: string
}

export interface BrowserFetchRequest {
  tabId: string
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

export interface BrowserFetchResponse {
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  body: string
  /** Set when the body was cut short; the full response can be read directly in the browser's DevTools if needed. */
  truncated?: boolean
}

export const browserBodyLimit = 65_536
