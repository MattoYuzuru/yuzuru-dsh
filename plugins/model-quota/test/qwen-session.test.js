import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchSession, isSessionCapableTarget, projectSession, sessionAvailable } from '../core/qwen-session.js'

test('isolated login returns quota only and fails closed on malformed replies', () => {
  const t = { adapter: 'qwencloud', providerId: 'qwen-token-plan-individual' }
  assert.equal(sessionAvailable(t), false)
  const result = projectSession({
    usage: { data: { per1MonthPercentage: 0.23 }, ignored: 'unrelated' },
    subscription: { specCode: 'essential' },
    config: { essential: { monthly: 1000 } },
  }, t)
  const snap = result.project()
  assert.equal(snap.windows[0].id, 'qwencloud-monthly')
  assert.equal(JSON.stringify(snap).includes('unrelated'), false)
  assert.throws(() => projectSession({ usage: {} }, t))
  assert.equal(sessionAvailable({ ...t, quotaHost: 'https://test.invalid' }), false)
  assert.equal(sessionAvailable({ ...t, providerId: 'different-account' }), false)
})

test('isSessionCapableTarget gates on adapter === qwencloud (not hardcoded providerId) and fetchSession distinguishes transient vs no-auth errors', async () => {
  const caps = { platform: 'darwin', arch: 'arm64', hasHelper: true, isTest: false }
  assert.equal(isSessionCapableTarget({ adapter: 'qwencloud', providerId: 'qwen-token-plan-individual' }, caps), true)
  assert.equal(isSessionCapableTarget({ adapter: 'qwencloud', providerId: 'qwen-token-plan-pro' }, caps), true)
  assert.equal(isSessionCapableTarget({ adapter: 'qwencloud', providerId: 'qwencloud' }, caps), true)
  assert.equal(isSessionCapableTarget({ adapter: 'zai', providerId: 'qwen-token-plan-individual' }, caps), false)
  assert.equal(isSessionCapableTarget({ adapter: 'qwencloud', providerId: 'qwencloud', quotaHost: 'https://home.qwencloud.com' }, caps), false)
  assert.equal(isSessionCapableTarget({ adapter: 'qwencloud', providerId: 'qwencloud', region: 'cn-beijing' }, caps), false)

  const target = { adapter: 'qwencloud', providerId: 'qwen-token-plan-pro', providerName: 'Qwen Token Plan' }

  // Exit code 2 -> quota/no-auth
  await assert.rejects(
    () => fetchSession(target, {
      bypassAvailability: true,
      execFile: (_bin, _args, _opts, cb) => cb({ code: 2 }, ''),
    }),
    err => err?.quotaCode === 'quota/no-auth',
  )

  // Exit code 3 (timeout) or 4 (transient WebKit load error) -> transient non-auth error
  await assert.rejects(
    () => fetchSession(target, {
      bypassAvailability: true,
      execFile: (_bin, _args, _opts, cb) => cb({ code: 3 }, ''),
    }),
    err => err?.quotaCode === undefined && /timed out/i.test(err.message),
  )
  await assert.rejects(
    () => fetchSession(target, {
      bypassAvailability: true,
      execFile: (_bin, _args, _opts, cb) => cb({ code: 4 }, ''),
    }),
    err => err?.quotaCode === undefined && /unavailable/i.test(err.message),
  )

  // Structured __qwenStatus markers in stdout
  await assert.rejects(
    () => fetchSession(target, {
      bypassAvailability: true,
      execFile: (_bin, _args, _opts, cb) => cb(null, JSON.stringify({ __qwenStatus: 'transient' })),
    }),
    err => err?.quotaCode === undefined,
  )
  await assert.rejects(
    () => fetchSession(target, {
      bypassAvailability: true,
      execFile: (_bin, _args, _opts, cb) => cb(null, JSON.stringify({ __qwenStatus: 'no_auth' })),
    }),
    err => err?.quotaCode === 'quota/no-auth',
  )

  // Valid stdout payload works for generic qwencloud providerId
  const ok = await fetchSession(target, {
    bypassAvailability: true,
    skipMarker: true,
    execFile: (_bin, _args, _opts, cb) => cb(null, JSON.stringify({
      usage: { data: { per1MonthPercentage: 0.4 } },
      subscription: { specCode: 'essential' },
      config: { essential: { monthly: 1000 } },
    })),
  })
  assert.equal(ok.project().providerId, 'qwen-token-plan-pro')
  assert.equal(ok.project().windows[0].remainingPercent, 60)
})
