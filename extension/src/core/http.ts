import * as http from 'http';
import * as https from 'https';

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
}

/** Sends one request. Network failures reject with an Error whose `code` is Node's error code. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

/**
 * The Node http/https modules, not `fetch`: inside VS Code these honour `http.proxy`,
 * `http.proxyStrictSSL` and the operating system's certificate store (`http.systemCertificates`),
 * which corporate networks need.
 */
export const nodeTransport: HttpTransport = (request) =>
  new Promise<HttpResponse>((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch (error) {
      reject(error);
      return;
    }
    const module = url.protocol === 'http:' ? http : https;
    const req = module.request(
      url,
      { method: request.method, headers: request.headers, timeout: request.timeoutMs, signal: request.signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const headers: Record<string, string | undefined> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
          }
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('timeout', () => {
      const error = new Error(`timed out after ${request.timeoutMs} ms`) as NodeJS.ErrnoException;
      error.code = 'ETIMEDOUT';
      req.destroy(error);
    });
    req.on('error', reject);
    if (request.body !== undefined) {
      req.write(request.body);
    }
    req.end();
  });
