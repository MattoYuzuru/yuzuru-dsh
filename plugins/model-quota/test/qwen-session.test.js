import test from 'node:test'
import assert from 'node:assert/strict'
import {projectSession, sessionAvailable} from '../core/qwen-session.js'

test('isolated login returns quota only and fails closed on malformed replies',()=>{
  const t={adapter:'qwencloud',providerId:'qwen-token-plan-individual'}
  assert.equal(sessionAvailable(t),false)
  const result=projectSession({usage:{data:{per1MonthPercentage:0.23},ignored:'unrelated'},subscription:{specCode:'essential'},config:{essential:{monthly:1000}}},t)
  const snap=result.project()
  assert.equal(snap.windows[0].id,'qwencloud-monthly')
  assert.equal(JSON.stringify(snap).includes('unrelated'),false)
  assert.throws(()=>projectSession({usage:{}},t))
  assert.equal(sessionAvailable({...t,quotaHost:'https://test.invalid'}),false)
  assert.equal(sessionAvailable({...t,providerId:'different-account'}),false)
})
