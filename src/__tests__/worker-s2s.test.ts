import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../worker.js';

const secret = 'worker-test-signing-key-for-local-tests';
const configured = { CONDUIT_S2S_SECRET: secret };
const origin = 'https://client.example';
const allowOrigin = 'Access-Control-Allow-Origin';

function sign(key = secret, seconds = Math.floor(Date.now() / 1000)) {
  const timestamp = `t=${seconds}`;
  const signature = createHmac('sha256', key).update(timestamp).digest('hex');
  return `${timestamp},v1=${signature}`;
}

function post(env: Env, signature?: string, requestOrigin = origin, credentials: Record<string, string> = {}) {
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    Origin: requestOrigin,
    ...credentials,
  });
  if (signature) headers.set('X-Gateway-S2S', signature);
  return worker.fetch(
    new Request('https://worker.local/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
    env
  );
}

describe('Worker gateway signing', () => {
  it.each([undefined, 'env', 'gateway'])(
    'refuses a missing secret with AUTH_MODE=%s',
    async (mode) => {
      const res = await post({ AUTH_MODE: mode });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining('CONDUIT_S2S_SECRET'),
      });
    }
  );

  it('allows an empty secret only with the local development flag', async () => {
    expect((await post({ MCP_ALLOW_INSECURE_DEV: '1' })).status).toBe(200);
    expect((await post({ MCP_ALLOW_INSECURE_DEV: 'true' })).status).toBe(503);
    const placeholder = await post({ CONDUIT_S2S_SECRET: '  ChangeMe ', MCP_ALLOW_INSECURE_DEV: '1' });
    expect(placeholder.status).toBe(503);
  });

  it.each(['GET', 'DELETE'])('requires a signature on %s requests', async (method) => {
    const request = new Request('https://worker.local/mcp', { method });
    expect((await worker.fetch(request, configured)).status).toBe(401);
  });

  it.each([undefined, 'env', 'gateway'])('checks signing first with AUTH_MODE=%s', async (mode) => {
    const res = await post({ ...configured, AUTH_MODE: mode, MCP_ALLOW_INSECURE_DEV: '1' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
    });
  });

  it('refuses wrong and expired signatures', async () => {
    expect((await post(configured, sign('wrong-key'))).status).toBe(401);
    const expired = sign(secret, Math.floor(Date.now() / 1000) - 301);
    expect((await post(configured, expired)).status).toBe(401);
  });

  it('serves signed requests after trimming the secret', async () => {
    const res = await post({ CONDUIT_S2S_SECRET: `  ${secret}  ` }, sign());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"result":{}');
  });

  it('requires per-request credentials in gateway mode even with Worker bindings', async () => {
    const env = {
      ...configured,
      AUTH_MODE: 'gateway',
      MIMECAST_CLIENT_ID: 'binding-id',
      MIMECAST_CLIENT_SECRET: 'binding-secret',
    };
    const missing = await post(env, sign());
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ error: 'Missing credentials' });
    const signed = await post(env, sign(), origin, {
      'X-Mimecast-Client-ID': 'request-id',
      'X-Mimecast-Client-Secret': 'request-secret',
    });
    expect(signed.status).toBe(200);
  });
});

describe('Worker CORS', () => {
  it.each([undefined, `https://other.example, ${origin}`])(
    'applies the origin policy to every route with allowlist %s',
    async (CORS_ALLOWED_ORIGINS) => {
      const env = { CORS_ALLOWED_ORIGINS };
      const request = (path: string, method = 'GET') =>
        worker.fetch(new Request(`https://worker.local${path}`, { method, headers: { Origin: origin } }), env);
      const responses = [
        await request('/health'),
        await request('/healthz'),
        await request('/mcp', 'OPTIONS'),
        await post({ ...env, ...configured }, sign()),
        await post({ ...env, ...configured }),
        await post(env),
        await request('/unknown'),
      ];
      expect(responses.map((res) => res.status)).toEqual([200, 200, 204, 200, 401, 503, 404]);
      for (const res of responses) {
        expect(res.headers.get(allowOrigin)).toBe(CORS_ALLOWED_ORIGINS ? origin : null);
        if (CORS_ALLOWED_ORIGINS) expect(res.headers.get('Vary')).toContain('Origin');
      }
    }
  );

  it.each(['https://client.example.other', '*'])('does not echo %s', async (value) => {
    const res = await post({ CORS_ALLOWED_ORIGINS: `${origin}, *` }, undefined, value);
    expect(res.headers.get(allowOrigin)).toBeNull();
  });
});

describe('Worker configuration boundaries', () => {
  it.each([undefined, '1'])('rejects 31 characters with dev flag %s', async (flag) => {
    expect((await post({ CONDUIT_S2S_SECRET: 'a'.repeat(31), MCP_ALLOW_INSECURE_DEV: flag })).status).toBe(503);
  });
  it.each([undefined, '', 'env', 'gateway'])('serves 32 characters with mode %s', async (mode) => {
    const key = 'a'.repeat(32);
    const res = await post({ CONDUIT_S2S_SECRET: key, AUTH_MODE: mode }, sign(key), origin, {
      'X-Mimecast-Client-ID': 'id', 'X-Mimecast-Client-Secret': 'key',
    });
    expect(res.status).toBe(200);
  });
  it('checks signing before rejecting unknown mode', async () => {
    const env = { ...configured, AUTH_MODE: 'invalid' };
    expect((await post(env)).status).toBe(401);
    expect((await post({ AUTH_MODE: 'invalid' })).status).toBe(503);
    const res = await post(env, sign());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' });
  });
  it.each([undefined, 'https://denied.example'])('varies responses with Origin %s', async (value) => {
    for (const path of ['/health', '/mcp', '/missing']) {
      const res = await worker.fetch(new Request('https://worker.local' + path, {
        headers: value ? { Origin: value } : {},
      }), { CORS_ALLOWED_ORIGINS: origin });
      expect(res.headers.get('Vary')).toBe('Origin');
      expect(res.headers.get(allowOrigin)).toBeNull();
    }
  });
});
