import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createBrowserBridge } from '../server/browser-bridge.ts'
import { checkBrowserStatus } from '../server/browser-status.ts'
import { readKraflrSettings, resolveBrowserCdpUrl, writeKraflrSettings } from '../server/kraflr-settings.ts'

/** A fake Chrome DevTools HTTP endpoint for /json/version and /json/list. */
function fakeChrome(tabs: { id: string; title: string; url: string; type?: string }[] = [{ id: 'tab-1', title: 'Demo app', url: 'https://app.example.test/', type: 'page' }]) {
  let server: Server
  return new Promise<{ base: string; close: () => Promise<void> }>((resolve) => {
    server = createServer((request, response) => {
      const path = (request.url ?? '').split('?')[0]
      if (path === '/json/version') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ Browser: 'FakeChrome/1.0' })); return }
      if (path === '/json/list') {
        const port = (server.address() as AddressInfo).port
        const wire = tabs.map((tab) => ({ ...tab, type: tab.type ?? 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${tab.id}` }))
        response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(wire)); return
      }
      response.statusCode = 404; response.end()
    })
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({ base: `http://127.0.0.1:${port}`, close: () => new Promise((done) => { server.close(() => done()) }) })
    })
  })
}

test('the bridge lists /json/list page targets; non-page types are hidden; a missing tab is refused', async (t) => {
  const chrome = await fakeChrome([
    { id: 'page-1', title: 'Shop', url: 'https://shop.example.test/', type: 'page' },
    { id: 'iframe-1', title: 'ads', url: 'https://ads.example.test/', type: 'iframe' },
    { id: 'sw-1', title: 'sw', url: 'https://shop.example.test/sw.js', type: 'service_worker' },
  ])
  t.after(() => chrome.close())

  const bridge = createBrowserBridge(chrome.base)
  assert.equal(bridge.configured(), true); assert.equal(bridge.url, chrome.base)
  const tabs = await bridge.listTabs()
  assert.deepEqual(tabs.map((tab) => tab.id), ['page-1'])
  await assert.rejects(() => bridge.fetchInTab({ tabId: 'nope', url: 'https://shop.example.test/' }), /not available/)
})

test('the resolver can be a function, picking up a URL change without re-constructing the bridge', async (t) => {
  const chrome = await fakeChrome(); t.after(() => chrome.close())
  let current: string | undefined
  const bridge = createBrowserBridge(() => current)
  assert.equal(bridge.configured(), false)
  await assert.rejects(() => bridge.listTabs(), /not configured/)
  current = chrome.base
  assert.equal(bridge.configured(), true)
  assert.equal((await bridge.listTabs()).length, 1)
})

test('status says configured when a URL is saved, connected when the endpoint answers, and reports the error otherwise', async (t) => {
  const chrome = await fakeChrome(); t.after(() => chrome.close())
  assert.deepEqual(await checkBrowserStatus(undefined), { configured: false })
  assert.deepEqual(await checkBrowserStatus(''), { configured: false })
  const good = await checkBrowserStatus(chrome.base)
  assert.equal(good.configured, true); assert.equal(good.connected, true); assert.equal(good.tabs, 1)

  const bad = await checkBrowserStatus('http://127.0.0.1:1')
  assert.equal(bad.configured, true); assert.equal(bad.connected, false); assert.ok(bad.reason, 'the reason is reported')
})

test('the browser CDP URL round-trips through the settings file, an empty value clears it, and the env var overrides the saved one', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kraflr-browser-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(resolveBrowserCdpUrl(dir), undefined)
  writeKraflrSettings(dir, { browserCdpUrl: 'http://127.0.0.1:9222' })
  assert.equal(resolveBrowserCdpUrl(dir), 'http://127.0.0.1:9222')
  assert.equal(readKraflrSettings(dir).browserCdpUrl, 'http://127.0.0.1:9222')
  writeKraflrSettings(dir, { browserCdpUrl: '' })
  assert.equal(resolveBrowserCdpUrl(dir), undefined)

  writeKraflrSettings(dir, { browserCdpUrl: 'http://127.0.0.1:9222' })
  process.env.KRAFLR_BROWSER_CDP_URL = 'http://127.0.0.1:9999'
  try { assert.equal(resolveBrowserCdpUrl(dir), 'http://127.0.0.1:9999') }
  finally { delete process.env.KRAFLR_BROWSER_CDP_URL }
})
