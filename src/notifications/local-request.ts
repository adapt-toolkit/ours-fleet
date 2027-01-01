import { Agent, request } from 'node:http';

/**
 * POST to an HTTP service on this computer over a direct connection to its literal loopback address. The built-in
 * fetch can be routed through a proxy by the environment (`--use-env-proxy`, NODE_USE_ENV_PROXY), even for loopback;
 * an agent of our own never is. Redirects are returned, not followed.
 */
export function postLocal(url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(init.body);
    const call = request(url, { method: 'POST', agent: new Agent(), signal: init.signal,
      headers: { ...init.headers, 'Content-Length': body.length } }, async reply => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of reply) chunks.push(chunk as Buffer);
        const status = reply.statusCode ?? 0, retry = reply.headers['retry-after'];
        resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks),
          { status, headers: retry ? { 'retry-after': retry } : {} }));
      } catch (error) { reject(error); }
    });
    call.on('error', reject);
    call.end(body);
  });
}
