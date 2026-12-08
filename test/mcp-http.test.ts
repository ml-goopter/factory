import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import type {Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {duplexPair} from 'node:stream';
import {after, test} from 'node:test';

import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import {
  bearerMatches,
  checkHost,
  createHttpServer,
  isLoopbackHost,
  readToken,
  serveMcpHttp,
} from '../src/mcp-http.js';
import {createFactoryServer, runEnv} from '../src/mcp-server.js';

const dirs: string[] = [];
const servers: Server[] = [];
const TOKEN = 'secret-token-123';

after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  for (const dir of dirs) {
    await rm(dir, {recursive: true, force: true});
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'factory-http-'));
  dirs.push(dir);
  return dir;
}

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

async function canListenOnLoopback(): Promise<boolean> {
  const probe = createServer();
  return new Promise(resolve => {
    probe.once('error', () => resolve(false));
    probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

const LOOPBACK_SKIP = (await canListenOnLoopback())
  ? false
  : 'binding a local TCP port is not permitted here';

// Sends each request to the real http.Server over an in-memory socket, so
// the handler and the MCP transport run unchanged without binding a port.
function inMemoryFetch(server: Server): Fetch {
  return async (url, init) => {
    const req = new Request(url, init);
    const body = Buffer.from(await req.arrayBuffer());
    const target = new URL(req.url);
    const [clientSide, serverSide] = duplexPair();
    server.emit('connection', serverSide);
    return new Promise<Response>((resolve, reject) => {
      const outgoing = request(
        {
          method: req.method,
          host: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          headers: Object.fromEntries(req.headers),
          createConnection: () => clientSide,
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            clientSide.destroy();
            const headers = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              headers.set(
                name,
                Array.isArray(value) ? value.join(', ') : value,
              );
            }
            const status = res.statusCode ?? 500;
            resolve(
              new Response(
                status === 204 || status === 304 ? null : Buffer.concat(chunks),
                {status, headers},
              ),
            );
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body.length > 0 ? body : undefined);
    });
  };
}

const URL_MCP = 'http://127.0.0.1:7341/mcp';

async function testServer(): Promise<Fetch> {
  const home = await makeDir();
  const server = createHttpServer({
    token: TOKEN,
    createServer: () =>
      createFactoryServer({
        factoryHome: home,
        maxRuns: 1,
        spawn: () => {
          throw new Error('spawn should not be called');
        },
      }),
  });
  servers.push(server);
  return inMemoryFetch(server);
}

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: {name: 'test', version: '1'},
  },
};

function post(fetch: Fetch, url: string, headers: Record<string, string>) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(INIT),
  });
}

void test('readToken refuses to start without a token', async () => {
  await assert.rejects(
    readToken(undefined, {}),
    /needs a token: pass --token-file <path> or set FACTORY_MCP_TOKEN/,
  );
  await assert.rejects(
    readToken(undefined, {FACTORY_MCP_TOKEN: '  '}),
    /needs a token/,
  );
});

void test('readToken takes the env token, and the file over the env', async () => {
  assert.equal(
    await readToken(undefined, {FACTORY_MCP_TOKEN: ' abc\n'}),
    'abc',
  );
  const dir = await makeDir();
  const file = path.join(dir, 'token');
  await writeFile(file, 'from-file\n', {mode: 0o600});
  await chmod(file, 0o600);
  assert.equal(
    await readToken(file, {FACTORY_MCP_TOKEN: 'from-env'}),
    'from-file',
  );
});

void test('readToken refuses a token file open to group or others', async () => {
  const dir = await makeDir();
  const file = path.join(dir, 'token');
  await writeFile(file, 'tok\n');
  for (const mode of [0o640, 0o604, 0o644]) {
    await chmod(file, mode);
    await assert.rejects(
      readToken(file, {}),
      /open to group or others; run chmod 600/,
    );
  }
  await chmod(file, 0o400);
  assert.equal(await readToken(file, {}), 'tok');
});

void test('readToken refuses an empty or missing token file', async () => {
  const dir = await makeDir();
  const file = path.join(dir, 'token');
  await writeFile(file, '\n');
  await chmod(file, 0o600);
  await assert.rejects(readToken(file, {}), /is empty/);
  await writeFile(file, 'two words\n');
  await assert.rejects(readToken(file, {}), /must not contain whitespace/);
  await assert.rejects(
    readToken(undefined, {FACTORY_MCP_TOKEN: 'a b'}),
    /FACTORY_MCP_TOKEN must not contain whitespace/,
  );
  await assert.rejects(readToken(path.join(dir, 'missing'), {}), /ENOENT/);
});

void test('serveMcpHttp refuses to start without a token', async () => {
  const home = await makeDir();
  await assert.rejects(
    serveMcpHttp(
      home,
      {host: '127.0.0.1', port: 0, allowRemote: false},
      {env: {}, log: () => {}},
    ),
    /needs a token/,
  );
});

void test('loopback hosts need no flag; others need --allow-remote and warn', () => {
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(host), true, host);
    assert.equal(checkHost(host, false), undefined);
  }
  for (const host of ['0.0.0.0', '192.168.1.5', '::', 'example.com']) {
    assert.equal(isLoopbackHost(host), false, host);
    assert.throws(() => checkHost(host, false), /add --allow-remote/);
    assert.match(checkHost(host, true) ?? '', /^Warning: listening on/);
  }
});

void test('serveMcpHttp refuses a non-loopback host without --allow-remote', async () => {
  const home = await makeDir();
  await assert.rejects(
    serveMcpHttp(
      home,
      {host: '0.0.0.0', port: 0, allowRemote: false},
      {env: {FACTORY_MCP_TOKEN: TOKEN}, log: () => {}},
    ),
    /not a loopback address/,
  );
});

void test('bearerMatches accepts only the exact bearer token', () => {
  assert.equal(bearerMatches(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(bearerMatches(`bearer ${TOKEN}`, TOKEN), true);
  assert.equal(bearerMatches(undefined, TOKEN), false);
  assert.equal(bearerMatches('', TOKEN), false);
  assert.equal(bearerMatches(TOKEN, TOKEN), false);
  assert.equal(bearerMatches(`Basic ${TOKEN}`, TOKEN), false);
  assert.equal(bearerMatches(`Bearer ${TOKEN}x`, TOKEN), false);
  assert.equal(bearerMatches('Bearer wrong', TOKEN), false);
});

void test('requests without the right token get 401', async () => {
  const fetch = await testServer();
  for (const headers of [
    {} as Record<string, string>,
    {Authorization: 'Bearer wrong'},
    {Authorization: `Bearer ${TOKEN}x`},
    {Authorization: `Basic ${TOKEN}`},
  ]) {
    const res = await post(fetch, URL_MCP, headers);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    assert.deepEqual(await res.json(), {
      jsonrpc: '2.0',
      error: {code: -32000, message: 'Unauthorized'},
      id: null,
    });
  }
  const get = await fetch(URL_MCP);
  assert.equal(get.status, 401);
  await get.text();
  const other = await fetch(URL_MCP.replace('/mcp', '/other'));
  assert.equal(other.status, 401);
  await other.text();
});

void test('authorized requests to other paths or methods are refused', async () => {
  const fetch = await testServer();
  const auth = {Authorization: `Bearer ${TOKEN}`};
  const other = await fetch(URL_MCP.replace('/mcp', '/other'), {
    headers: auth,
  });
  assert.equal(other.status, 404);
  await other.text();
  const get = await fetch(URL_MCP, {headers: auth});
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  await get.text();
});

void test('tools/list works over HTTP with the right token', async () => {
  const fetch = await testServer();
  const client = new Client({name: 'test', version: '1'});
  const transport = new StreamableHTTPClientTransport(new URL(URL_MCP), {
    requestInit: {headers: {Authorization: `Bearer ${TOKEN}`}},
    fetch,
  });
  await client.connect(transport);
  try {
    const {tools} = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'cancel_pipeline',
      'factory_health',
      'get_repo_profile',
      'list_runs',
      'pipeline_result',
      'pipeline_status',
      'resume_pipeline',
      'save_repo_profile',
      'start_pipeline',
    ]);
    const listed = await client.callTool({name: 'list_runs', arguments: {}});
    assert.deepEqual(listed.content, [{type: 'text', text: '[]'}]);
  } finally {
    await client.close();
  }
});

void test('a client without the token cannot connect', async () => {
  const fetch = await testServer();
  const client = new Client({name: 'test', version: '1'});
  await assert.rejects(
    client.connect(
      new StreamableHTTPClientTransport(new URL(URL_MCP), {fetch}),
    ),
  );
});

void test(
  'serveMcpHttp listens on the loopback host and logs the URL',
  {skip: LOOPBACK_SKIP},
  async () => {
    const home = await makeDir();
    const lines: string[] = [];
    let listening: (s: Server) => void = () => {};
    const ready = new Promise<Server>(resolve => {
      listening = resolve;
    });
    const served = serveMcpHttp(
      home,
      {host: '127.0.0.1', port: 0, allowRemote: false},
      {
        env: {FACTORY_MCP_TOKEN: TOKEN},
        log: s => lines.push(s),
        onListening: s => listening(s),
      },
    );
    const server = await Promise.race([
      ready,
      served.then(() => {
        throw new Error('server closed before listening');
      }),
    ]);
    const address = server.address() as AddressInfo;
    assert.equal(address.address, '127.0.0.1');
    assert.deepEqual(lines, [
      `factory MCP server listening on http://127.0.0.1:${address.port}/mcp\n`,
    ]);
    const res = await post(
      globalThis.fetch,
      `http://127.0.0.1:${address.port}/mcp`,
      {},
    );
    assert.equal(res.status, 401);
    await res.text();
    server.close();
    await served;
  },
);

void test('run processes never get the HTTP bearer token', () => {
  const env = runEnv({FACTORY_MCP_TOKEN: TOKEN, PATH: '/bin'}, '/srv/fh');
  assert.deepEqual(env, {PATH: '/bin', FACTORY_HOME: '/srv/fh'});
});

const HAS_IPV6_LOOPBACK = Object.values(os.networkInterfaces()).some(list =>
  (list ?? []).some(info => info.address === '::1'),
);

void test(
  'serveMcpHttp listens on a bracketed IPv6 loopback host',
  {skip: !HAS_IPV6_LOOPBACK},
  async () => {
    const home = await makeDir();
    const lines: string[] = [];
    let listening: (s: Server) => void = () => {};
    const ready = new Promise<Server>(resolve => {
      listening = resolve;
    });
    const served = serveMcpHttp(
      home,
      {host: '[::1]', port: 0, allowRemote: false},
      {
        env: {FACTORY_MCP_TOKEN: TOKEN},
        log: s => lines.push(s),
        onListening: s => listening(s),
      },
    );
    const server = await Promise.race([
      ready,
      served.then(() => {
        throw new Error('server closed before listening');
      }),
    ]);
    const address = server.address() as AddressInfo;
    assert.equal(address.address, '::1');
    assert.deepEqual(lines, [
      `factory MCP server listening on http://[::1]:${address.port}/mcp\n`,
    ]);
    server.close();
    await served;
  },
);
