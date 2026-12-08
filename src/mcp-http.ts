import {createHash, timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {open} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {IncomingMessage, Server, ServerResponse} from 'node:http';
import net from 'node:net';

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import {
  createFactoryServer,
  createSerializer,
  defaultMcpDeps,
} from './mcp-server.js';

export const MCP_PATH = '/mcp';
export const TOKEN_ENV = 'FACTORY_MCP_TOKEN';

export interface HttpServeOptions {
  host: string;
  port: number;
  tokenFile?: string;
  allowRemote: boolean;
}

export interface HttpServeIo {
  env?: NodeJS.ProcessEnv;
  log?: (s: string) => void;
  onListening?: (server: Server) => void;
}

export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (bare === 'localhost') return true;
  if (net.isIPv4(bare)) return bare.startsWith('127.');
  if (net.isIPv6(bare)) {
    if (bare === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(bare)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
    return mapped !== null && mapped[1].startsWith('127.');
  }
  return false;
}

export function checkHost(
  host: string,
  allowRemote: boolean,
): string | undefined {
  if (isLoopbackHost(host)) return undefined;
  if (!allowRemote) {
    throw new Error(
      `Host ${host} is not a loopback address; add --allow-remote to listen on it`,
    );
  }
  return `Warning: listening on non-loopback host ${host}. Anyone who can reach this port and holds the token can start code-editing agents on this machine, and plain HTTP sends the token unencrypted; put a TLS proxy or a private network in front of it.`;
}

function requireTokenShape(token: string, source: string): string {
  if (token === '') {
    throw new Error(`${source} is empty`);
  }
  if (/\s/.test(token)) {
    throw new Error(`${source} must not contain whitespace`);
  }
  return token;
}

async function readTokenFile(tokenFile: string): Promise<string> {
  const file = await open(tokenFile, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new Error(`Token file ${tokenFile} is not a file`);
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error(
        `Token file ${tokenFile} is open to group or others; run chmod 600 ${tokenFile}`,
      );
    }
    const token = (await file.readFile('utf8')).trim();
    return requireTokenShape(token, `Token file ${tokenFile}`);
  } finally {
    await file.close();
  }
}

export async function readToken(
  tokenFile: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  if (tokenFile !== undefined) return readTokenFile(tokenFile);
  const token = env[TOKEN_ENV]?.trim();
  if (token === undefined || token === '') {
    throw new Error(
      `serve-mcp --http needs a token: pass --token-file <path> or set ${TOKEN_ENV}`,
    );
  }
  return requireTokenShape(token, TOKEN_ENV);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function bearerMatches(
  header: string | undefined,
  token: string,
): boolean {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? '');
  const given = match === null ? '' : match[1];
  const equal = timingSafeEqual(digest(given), digest(token));
  return match !== null && equal;
}

function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {'Content-Type': 'application/json', ...headers});
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {code: -32000, message},
      id: null,
    }),
  );
}

export interface HttpHandlerOptions {
  token: string;
  createServer: () => McpServer;
}

export interface HttpServerOptions extends HttpHandlerOptions {
  host: string;
  port: number;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: HttpHandlerOptions,
): Promise<void> {
  if (!bearerMatches(req.headers.authorization, options.token)) {
    sendError(res, 401, 'Unauthorized', {'WWW-Authenticate': 'Bearer'});
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== MCP_PATH) {
    sendError(res, 404, 'Not found');
    return;
  }
  if (req.method !== 'POST') {
    sendError(res, 405, 'Method not allowed', {Allow: 'POST'});
    return;
  }
  const server = options.createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export function createHttpServer(options: HttpHandlerOptions): Server {
  return createServer((req, res) => {
    handle(req, res, options).catch(() => {
      if (!res.headersSent) {
        sendError(res, 500, 'Internal server error');
      } else {
        res.end();
      }
    });
  });
}

export async function startHttpServer(
  options: HttpServerOptions,
): Promise<Server> {
  const http = createHttpServer(options);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    http.once('error', onError);
    http.listen(options.port, options.host, () => {
      http.removeListener('error', onError);
      resolve();
    });
  });
  return http;
}

export async function serveMcpHttp(
  factoryHome: string,
  options: HttpServeOptions,
  io: HttpServeIo = {},
): Promise<void> {
  const log = io.log ?? ((s: string) => void process.stderr.write(s));
  const warning = checkHost(options.host, options.allowRemote);
  const listenHost = options.host.replace(/^\[(.*)\]$/, '$1');
  const token = await readToken(options.tokenFile, io.env ?? process.env);
  if (warning !== undefined) log(`${warning}\n`);
  const deps = {...defaultMcpDeps(factoryHome), serialize: createSerializer()};
  const http = await startHttpServer({
    host: listenHost,
    port: options.port,
    token,
    createServer: () => createFactoryServer(deps),
  });
  const address = http.address();
  const port =
    address !== null && typeof address === 'object'
      ? address.port
      : options.port;
  const host = net.isIPv6(listenHost) ? `[${listenHost}]` : listenHost;
  log(`factory MCP server listening on http://${host}:${port}${MCP_PATH}\n`);
  const closed = once(http, 'close');
  io.onListening?.(http);
  await closed;
}
