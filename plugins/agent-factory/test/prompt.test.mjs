import test from 'node:test'
import assert from 'node:assert/strict'
import { registerFactoryPromptSections, ARMED_SECTION_NAME } from '../core/agent/prompt-section.js'

test('armed prompt belongs to the plugin, gated by live root and declaration on each generation', () => {
  const agent = { id: 'existing' }
  const sections = new Map()
  const services = {
    subagents: { rootOf: () => agent },
    systemPrompt: { section(def) {
      assert(!sections.has(def.name))
      sections.set(def.name,def)
      return () => sections.delete(def.name)
    }},
  }
  const calls = []
  for (const armed of [true,false,true]) {
    const off = registerFactoryPromptSections({ get: key => services[key] }, {
      getSessionMode(id) { calls.push(id); return { armed } },
    })
    const prompt = sections.get(ARMED_SECTION_NAME)
    const declarations = [{name:'factory_orchestrate'}]
    assert.equal(prompt.text({ toolStep:{ agent, declarations:[] } }), '')
    assert.equal(prompt.text({ toolStep:{ agent:{id:'child'}, declarations } }), '')
    assert.equal(Boolean(prompt.text({ toolStep:{ agent, declarations } })),armed)
    off()
    assert.equal(sections.size,0)
  }
  assert.deepEqual(calls, ['existing','existing','existing'])
})
