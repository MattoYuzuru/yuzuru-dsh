// Optional owner-login dependency. Run separately in a staging copy with jose.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openRecords } from '../../src/siwc/records.js'
import { beginSignIn, resource } from '../../src/siwc/client.js'

test('Real JOSE verifies signed OIDC responses using local synthetic keys and mock discovery', async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dots-oidc-')))
  const records = openRecords(join(temp, 'siwc'), true)
  t.after(() => { records.close(); rmSync(temp, { force: true, recursive: true }) })
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const kid = randomUUID()
  const key = { ...await exportJWK(publicKey), kid, use: 'sig', alg: 'RS256' }
  const client = 'oaiapp_' + randomUUID()
  const issuer = 'https://auth.openai.com'
  const tokenUrl = issuer + '/api/accounts/oauth/token'
  let nonce, audience
  const fetchFn = async (target, opts) => {
    assert.equal(opts.redirect, 'error')
    if (target === issuer + '/.well-known/openid-configuration') return Response.json({
      issuer, token_endpoint: tokenUrl, jwks_uri: issuer + '/.well-known/jwks.json',
      authorization_endpoint: issuer + '/api/accounts/authorize',
    })
    if (target === issuer + '/.well-known/jwks.json') return Response.json({ keys: [key] })
    if (target === tokenUrl) return Response.json({
      token_type: 'Bearer', access_token: randomUUID(), refresh_token: randomUUID(),
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', expires_in: 3600,
      id_token: await new SignJWT({ nonce }).setIssuer(issuer).setAudience(audience).setSubject('local-subject')
        .setProtectedHeader({ alg: 'RS256', kid }).setIssuedAt().setExpirationTime('5m').sign(privateKey),
    })
    if (target === resource + '/models') return Response.json({ models: [{ slug: 'fixture', visibility: 'list' }] })
    throw new Error('Unrecognized test endpoint')
  }
  async function attempt(target) {
    const session = beginSignIn({ records, alias: 'test', ownerId: 42, port: 14885, fetchFn })
    const params = new URL(session.authorizeUrl).searchParams
    nonce = params.get('nonce')
    audience = target
    return session.finish(new URLSearchParams({ client_id: client, code: randomUUID(), state: params.get('state') }), async () => true)
  }
  await assert.rejects(attempt('another-client'), { code: 'ERR_JWT_CLAIM_VALIDATION_FAILED' })
  assert.equal(records.list().length, 0)
  assert.deepEqual(await attempt(client), { alias: 'test', models: ['fixture'] })
})
