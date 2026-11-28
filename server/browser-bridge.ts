import { browserBodyLimit, type BrowserFetchRequest, type BrowserFetchResponse, type BrowserTab } from '../shared/browser-bridge.ts'

/**
 * A minimal client for the Chrome DevTools Protocol, scoped to the two actions security research actually needs:
 * listing open tabs, and running a fetch() inside a tab's own context so a logged-in session is reused.
 * Node 22+'s built-in `WebSocket` and `fetch` do all the heavy lifting; no extra dependency is pulled in.
 */

type UrlResolver = string | (() => string | undefined)
export interface BrowserBridge {
  configured(): boolean
  readonly url: string | undefined
  listTabs(): Promise<BrowserTab[]>
  fetchInTab(request: BrowserFetchRequest): Promise<BrowserFetchResponse>
}

const connectTimeout = 2_500, callTimeout = 30_000

export function createBrowserBridge(resolver: UrlResolver): BrowserBridge {
  const resolve = typeof resolver === 'function' ? resolver : () => resolver
  const current = () => {
    const raw = resolve()?.trim()
    if (!raw) return
    try { return new URL(raw) } catch { return }
  }

  async function listTabsRaw(): Promise<BrowserTab[]> {
    const base = current()
    if (!base) throw new Error('The browser bridge is not configured. Save a CDP URL first.')
    const endpoint = new URL('/json/list', base)
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(connectTimeout), headers: { 'cache-control': 'no-cache' } })
    if (!response.ok) throw new Error(`Browser DevTools endpoint returned HTTP ${response.status}.`)
    const parsed = await response.json() as unknown
    if (!Array.isArray(parsed)) throw new Error('Browser DevTools /json/list did not return a list.')
    return parsed.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const record = item as Record<string, unknown>
      if (typeof record.id !== 'string' || typeof record.type !== 'string') return []
      return [{
        id: record.id,
        title: typeof record.title === 'string' ? record.title : '',
        url: typeof record.url === 'string' ? record.url : '',
        type: record.type,
        webSocketDebuggerUrl: typeof record.webSocketDebuggerUrl === 'string' ? record.webSocketDebuggerUrl : undefined,
      } as BrowserTab]
    })
  }

  async function listTabs() {
    const raw = await listTabsRaw()
    return raw.filter((tab) => tab.type === 'page')
  }

  async function fetchInTab(request: BrowserFetchRequest): Promise<BrowserFetchResponse> {
    const tabs = await listTabsRaw()
    const tab = tabs.find((item) => item.id === request.tabId && item.type === 'page')
    if (!tab?.webSocketDebuggerUrl) throw new Error('That tab is not available (closed, navigated away, or wrong type).')
    const expr = `(async () => {
      const response = await fetch(${JSON.stringify(request.url)}, {
        method: ${JSON.stringify(request.method ?? 'GET')},
        headers: ${JSON.stringify(request.headers ?? {})},${request.body !== undefined ? ` body: ${JSON.stringify(request.body)},` : ''}
        credentials: 'include',
        redirect: 'follow',
      });
      const text = await response.text();
      const headers = {};
      for (const [k, v] of response.headers.entries()) headers[k] = v;
      return { status: response.status, statusText: response.statusText, url: response.url, headers, body: text.slice(0, ${browserBodyLimit}), truncated: text.length > ${browserBodyLimit} };
    })()`
    const message = await evaluateInTab(tab.webSocketDebuggerUrl, expr)
    if (message.exceptionDetails) {
      const description = message.exceptionDetails.exception?.description ?? message.exceptionDetails.text ?? 'The browser rejected the request.'
      throw new Error(description)
    }
    if (!message.result || message.result.type !== 'object' || !message.result.value) throw new Error('The browser did not return a response object.')
    return message.result.value as BrowserFetchResponse
  }

  async function evaluateInTab(socketUrl: string, expression: string): Promise<{ result?: { type: string; value: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } }> {
    const ws = new WebSocket(socketUrl)
    try {
      await new Promise<void>((resolveOpen, rejectOpen) => {
        const timer = setTimeout(() => rejectOpen(new Error('Timed out opening the browser WebSocket.')), connectTimeout)
        ws.addEventListener('open', () => { clearTimeout(timer); resolveOpen() }, { once: true })
        ws.addEventListener('error', () => { clearTimeout(timer); rejectOpen(new Error('Could not open the browser WebSocket.')) }, { once: true })
      })
      const id = 1
      const call = new Promise<any>((resolveCall, rejectCall) => {
        const timer = setTimeout(() => rejectCall(new Error('Timed out waiting for a response from the browser.')), callTimeout)
        ws.addEventListener('message', (event) => {
          let text: string
          try { text = typeof event.data === 'string' ? event.data : String(event.data) } catch { return }
          try {
            const parsed = JSON.parse(text)
            if (parsed.id !== id) return
            clearTimeout(timer)
            if (parsed.error) rejectCall(new Error(parsed.error.message ?? 'Browser rejected the request.'))
            else resolveCall(parsed.result)
          } catch { /* ignore non-JSON payloads */ }
        })
        ws.addEventListener('close', () => { clearTimeout(timer); rejectCall(new Error('Browser WebSocket closed before responding.')) }, { once: true })
      })
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: false } }))
      return await call
    } finally {
      try { ws.close() } catch { /* already closed */ }
    }
  }

  return {
    get url() { return resolve()?.trim() || undefined },
    configured() { return Boolean(resolve()?.trim()) },
    listTabs,
    fetchInTab,
  }
}
