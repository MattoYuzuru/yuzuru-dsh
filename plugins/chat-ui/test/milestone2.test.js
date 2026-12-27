import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { connectWidget } from '../src/remote.js'
import { mount } from '../src/render.js'
import { mountA2UI } from '../src/a2ui.js'
import { fenceScope, fallbackScope } from '../src/state.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('connectWidget propagates caller AbortSignal without marking aborted requests as hostOffline', async () => {
  const ac = new AbortController()
  let seenSignal
  const p = connectWidget(
    JSON.stringify(['s1', '14:assistant-step1:0', 0, 1]),
    'dsh-ui',
    '{"v":1,"template":"mortgage","priceRub":1000,"downRub":0,"annualPct":1,"years":1}',
    async (_url, opts) => {
      seenSignal = opts.signal
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    },
    { signal: ac.signal },
  )
  ac.abort()
  await assert.rejects(p, err => {
    assert.ok(seenSignal)
    assert.equal(err.hostOffline, undefined, 'aborted unmount must not trigger false Host недоступен')
    return err.name === 'AbortError'
  })
})

test('connectWidget differentiates HTTP 5xx (hostOffline) vs HTTP 400 (hostRejected)', async () => {
  const scope = JSON.stringify(['s1', '14:assistant-step1:0', 0, 1])
  const code = '{"v":1,"template":"mortgage","priceRub":1000,"downRub":0,"annualPct":1,"years":1}'

  await assert.rejects(
    connectWidget(scope, 'dsh-ui', code, async () => new Response('down', { status: 503 })),
    err => err.hostOffline === true,
  )
  await assert.rejects(
    connectWidget(scope, 'dsh-ui', code, async () => Response.json({ error: 'bad digest' }, { status: 400 })),
    err => err.hostRejected === true && err.hostOffline !== true,
  )
})

test('render.js setDark updates theme in place without tearing down DOM nodes', () => {
  const mkNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag,
      hidden: false,
      attributes: attrs,
      dataset: {},
      children: [],
      style: {},
      className: '',
      append(...c) { this.children.push(...c) },
      replaceChildren(...c) { this.children = [...c] },
      setAttribute(k, v) { attrs.set(k, v) },
      removeAttribute(k) { attrs.delete(k) },
      toggleAttribute(k, v) { if (v) attrs.set(k, ''); else attrs.delete(k) },
      querySelectorAll: () => [],
      remove() {},
    }
  }
  const shadowChildren = []
  const host = {
    shadowRoot: { replaceChildren(...c) { shadowChildren.splice(0, shadowChildren.length, ...c) } },
    ownerDocument: {
      createElement: tag => mkNode(tag),
      createDocumentFragment: () => ({ nodeType: 11, childNodes: [], append(...n) { this.childNodes.push(...n) } }),
      createTextNode: text => ({ textContent: text }),
      defaultView: null,
    },
    dataset: {},
    attributes: new Map(),
    toggleAttribute(k, v) { if (v) this.attributes.set(k, ''); else this.attributes.delete(k) },
  }
  const stop = mount(host, 'dsh-visual', JSON.stringify({ v: 1, blocks: [{ type: 'text', text: 'Theme keep' }] }), { dark: false })
  const originalBox = shadowChildren[1]
  assert.equal(host.attributes.has('data-iu-dark'), false)
  stop.setDark(true)
  assert.equal(host.attributes.has('data-iu-dark'), true)
  assert.equal(shadowChildren[1], originalBox, 'setDark must update theme in-place without full DOM teardown')
  stop()
})

test('fenceScope counts [data-iu-fence] and [data-iu-host-counted] while excluding non-counted [data-iu-heal]', () => {
  const mk = () => ({ closest: q => (q.includes('think') ? null : node) })
  const canonical = mk()
  const metaCounted = mk()
  const jsonHealed = mk()
  const node = {
    dataset: { chatFlowKey: '14:assistant-step1:0', chatFlowKind: 'assistant-step' },
    querySelectorAll: sel => (sel.includes('data-iu-fence') ? [canonical, metaCounted] : [jsonHealed]),
  }
  assert.equal(fenceScope(canonical, 's'), JSON.stringify(['s', '14:assistant-step1:0', 0, 2]))
  assert.equal(fenceScope(metaCounted, 's'), JSON.stringify(['s', '14:assistant-step1:0', 1, 2]))
  assert.equal(fenceScope(jsonHealed, 's'), null)
  assert.equal(fallbackScope(jsonHealed, 's'), JSON.stringify(['json-fallback', 's', '14:assistant-step1:0', 0, 1]))
})

test('committed vendor bundles and size-capped client.js exist on disk', () => {
  const clientPath = join(ROOT, 'client.js')
  const mermaidVendor = join(ROOT, 'assets', 'vendor', 'mermaid.js')
  const echartsVendor = join(ROOT, 'assets', 'vendor', 'echarts.js')
  assert.equal(existsSync(clientPath), true)
  assert.equal(existsSync(mermaidVendor), true)
  assert.equal(existsSync(echartsVendor), true)
  assert.ok(statSync(clientPath).size < 250 * 1024, 'client.js must remain < 250 KB')
  assert.equal(existsSync(join(ROOT, 'src', 'bridge.js')), false)
  assert.equal(existsSync(join(ROOT, 'src', 'fallback.js')), false)
  assert.equal(existsSync(join(ROOT, 'cinema')), false)
})

test('mountA2UI supports prevalidated pass-through and fenceScope excludes [aria-busy="true"]', () => {
  const mkNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag,
      hidden: false,
      attributes: attrs,
      dataset: {},
      children: [],
      childNodes: [],
      style: {},
      className: '',
      append(...c) { this.children.push(...c); this.childNodes.push(...c) },
      replaceChildren(...c) { this.children = [...c]; this.childNodes = [...c] },
      setAttribute(k, v) { attrs.set(k, v) },
      getAttribute(k) { return attrs.get(k) ?? null },
      removeAttribute(k) { attrs.delete(k) },
      toggleAttribute(k, v) { if (v) attrs.set(k, ''); else attrs.delete(k) },
      addEventListener() {},
      querySelectorAll: () => [],
      remove() {},
    }
  }
  const root = {
    ownerDocument: {
      createElement: tag => mkNode(tag),
      createDocumentFragment: () => ({ nodeType: 11, childNodes: [], append(...n) { this.childNodes.push(...n) } }),
      createTextNode: text => ({ textContent: text }),
    },
    children: [],
    append(...c) { this.children.push(...c) },
  }
  const payload = {
    version: '1.0',
    createSurface: {
      surfaceId: 's',
      catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
      components: [{ id: 'root', component: 'Text', text: 'Prevalidated OK' }],
    },
  }
  const stop = mountA2UI(root, payload, { prevalidated: true })
  assert.equal(root.children.length, 2)
  stop()

  const doneEl = { closest: q => (q.includes('think') ? null : flowNode), getAttribute: () => null }
  const busyEl = { closest: q => (q.includes('think') ? null : flowNode), getAttribute: k => (k === 'aria-busy' ? 'true' : null) }
  const flowNode = {
    dataset: { chatFlowKey: '14:assistant-step1:0', chatFlowKind: 'assistant-step' },
    querySelectorAll: () => [doneEl, busyEl],
  }
  assert.equal(fenceScope(doneEl, 's1'), JSON.stringify(['s1', '14:assistant-step1:0', 0, 1]))
  assert.equal(fenceScope(busyEl, 's1'), null)
})
