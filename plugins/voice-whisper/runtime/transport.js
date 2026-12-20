import { ENDPOINTS, strictObject } from './service.js';

// Connection exact Fetch routes inherit the existing /api authentication,
// Host/Origin admission, owner-only principal fence, and Desktop transport.
// They do NOT compete with the one Typert /api RPC interceptor.
export function routeHandler(api, endpoint, lifetimeSignal, ownership = { pending: new Set(), closing: false }) {
  if (!ENDPOINTS.has(endpoint)) throw new Error('Unknown voice route');
  const handle = async request => {
    if (request.method !== 'POST') return new Response('not found', { status: 404 });
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return new Response('JSON required', { status: 415 });
    const length = Number(request.headers.get('content-length'));
    if (length > 6 * 1024 * 1024) return new Response('request too large', { status: 413 });
    let body;
    try {
      const text = await request.text();
      if (Buffer.byteLength(text, 'utf8') > 6 * 1024 * 1024) return new Response('request too large', { status: 413 });
      body = strictObject(JSON.parse(text), ['type', 'rpcId', 'method', 'payload']);
      if (body.type !== 'client-request' || typeof body.rpcId !== 'string' || !body.rpcId.length || body.rpcId.length > 200 || body.method !== endpoint || !Object.hasOwn(body, 'payload')) return new Response('invalid RPC envelope', { status: 400 });
    } catch { return new Response('invalid JSON request', { status: 400 }); }
    let result;
    try {
      const signal = AbortSignal.any([request.signal, lifetimeSignal].filter(Boolean));
      signal.throwIfAborted();
      result = { ok: true, value: await api.dispatch(endpoint, body.payload, signal, { kind: 'ui' }) };
    } catch (error) {
      const known = typeof error.code === 'string';
      result = { ok: false, error: { code: known ? error.code : 'voice/operation-failed', message: known ? String(error.message).slice(0, 250) : 'Voice operation failed; refresh or check the plugin setup', details: {} } };
    }
    return Response.json({ type: 'server-response', rpcId: body.rpcId, result });
  };
  return request => {
    if (ownership.closing) return Promise.resolve(new Response('plugin unloading', { status: 503 }));
    const operation = handle(request); ownership.pending.add(operation);
    const release = () => ownership.pending.delete(operation);
    operation.then(release, release);
    return operation;
  };
}
