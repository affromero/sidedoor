import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliBridgeClient,
  CliBridgeError,
  LocalCliExecutor,
  startCliBridgeServer,
  type CliBridgeServer,
} from '../../../src/runtime/cli-bridge';

const TOKEN = 'test-bridge-token-fixture-aaaa';
const TINY_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');

async function makeExecutable(dir: string, name: string, scriptBody: string): Promise<string> {
  const pathname = join(dir, name);
  await writeFile(pathname, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o700 });
  await chmod(pathname, 0o700);
  return pathname;
}

describe('cli-bridge server and client transport', () => {
  const cleanupPaths: string[] = [];
  const servers: CliBridgeServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (cleanupPaths.length > 0) {
      await rm(cleanupPaths.pop()!, { recursive: true, force: true });
    }
  });

  async function createSandbox() {
    const dir = await mkdtemp(join(tmpdir(), 'sidedoor-bridge-test-'));
    cleanupPaths.push(dir);
    return dir;
  }

  it('releases the only control slot when Codex rejects initialization', async () => {
    const dir = await createSandbox();
    const codex = await makeExecutable(
      dir,
      'codex',
      `
if (process.argv[2] === '--version') console.log('codex-cli 0.177.4');
else if (process.argv[2] === 'login') console.log('Logged in using ChatGPT');
else if (process.argv[2] === 'app-server') {
  process.stdin.resume();
  console.log(JSON.stringify({ id: 1, error: { code: -32600, message: 'Rejected' } }));
  setInterval(() => {}, 1000);
}
`,
    );
    const executor = new LocalCliExecutor({ commands: { codex }, controlConcurrency: 1 });
    const result = await executor.models('codex');
    expect(result.error).toBe('Codex model discovery failed.');
    expect((await executor.status('codex')).readiness).toBe('ready');
  });

  it('returns the answer of a Codex run that lost its connection for a moment', async () => {
    const dir = await createSandbox();
    const codex = await makeExecutable(
      dir,
      'codex',
      `
const print = (event) => console.log(JSON.stringify(event));
print({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' });
print({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Red' } });
print({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 } });
require('node:fs').writeFileSync(process.argv[process.argv.indexOf('-o') + 1], 'Red');
`,
    );
    const events = [];
    const executor = new LocalCliExecutor({ commands: { codex } });
    for await (const event of executor.exec({ provider: 'codex', prompt: 'Which color?' }))
      events.push(event);
    expect(events.map((event) => event.type)).toEqual(['text', 'usage', 'done']);
    expect(events.at(-1)).toMatchObject({ ok: true, finalText: 'Red' });
  });

  it.each([
    { name: 'stops with an error code', rest: '', exitCode: 1, code: 'exit_failed' },
    { name: 'stops within a record', rest: '{"type":"item.comp', exitCode: 1, code: 'exit_failed' },
    { name: 'ends within a record', rest: '{"type":"item.comp', exitCode: 0, code: 'protocol_error' },
  ])('passes on the reason of a Codex run that $name', async ({ rest, exitCode, code }) => {
    const dir = await createSandbox();
    const codex = await makeExecutable(
      dir,
      'codex',
      `
console.log(JSON.stringify({ type: 'error', message: 'usage limit reached' }));
process.stdout.write('${rest}');
process.exitCode = ${exitCode};
`,
    );
    const events: unknown[] = [];
    const run = async () => {
      const executor = new LocalCliExecutor({ commands: { codex } });
      for await (const event of executor.exec({ provider: 'codex', prompt: 'Which color?' }))
        events.push(event);
    };
    await expect(run()).rejects.toMatchObject({ code });
    expect(events).toEqual([{ type: 'failure', message: 'usage limit reached' }]);
  });

  it('cleans up after a reader that fails while Codex reconnects', async () => {
    const dir = await createSandbox();
    const codex = await makeExecutable(
      dir,
      'codex',
      `
const print = (event) => console.log(JSON.stringify(event));
print({ type: 'error', message: 'Reconnecting... 1/5' });
print({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: process.cwd() } });
setInterval(() => {}, 1000);
`,
    );
    const events = new LocalCliExecutor({ commands: { codex } }).exec({
      provider: 'codex',
      prompt: 'Where?',
    });
    const { value } = await events.next();
    expect(value).toEqual({ type: 'text', text: expect.stringContaining('sidedoor-cli-work-') });
    await expect(events.throw(new Error('reader failed'))).rejects.toThrow('reader failed');
    expect(existsSync((value as { text: string }).text)).toBe(false);
  });

  it('tells a reader that stops at the failure when Codex left a process behind', async () => {
    const dir = await createSandbox();
    const codex = await makeExecutable(
      dir,
      'codex',
      `
const print = (event) => console.log(JSON.stringify(event));
// Survives the end of Codex and keeps its output open.
const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'ignore'],
});
print({ type: 'error', message: 'Reconnecting... 1/5' });
print({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: String(helper.pid) } });
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    let helper = 0;
    const run = async () => {
      const executor = new LocalCliExecutor({ commands: { codex } });
      const request = { provider: 'codex', prompt: 'Which color?' } as const;
      for await (const event of executor.exec(request, controller.signal)) {
        if (event.type === 'failure') break;
        if (event.type === 'text') helper = Number(event.text);
        controller.abort();
      }
    };
    try {
      await expect(run()).rejects.toMatchObject({ code: 'cleanup_failed' });
    } finally {
      process.kill(helper);
    }
  });

  it('keeps personal files of the Codex home out of a request and a renewed sign-in in that home', async () => {
    const dir = await createSandbox();
    const codexHome = join(dir, '.codex');
    await mkdir(join(codexHome, 'agents'), { recursive: true });
    for (const name of ['AGENTS.md', 'agents/helper.toml', 'auth.json', 'config.toml', 'installation_id'])
      await writeFile(join(codexHome, name), 'before');
    const codex = await makeExecutable(
      dir,
      'codex',
      `
const fs = require('node:fs');
const home = process.env.CODEX_HOME;
const files = fs.readdirSync(home).sort();
if (files.includes('auth.json')) {
  // The way of Codex: a new file takes the place of the one behind the link.
  const signIn = fs.realpathSync(home + '/auth.json');
  fs.writeFileSync(signIn + '.new', 'renewed');
  fs.renameSync(signIn + '.new', signIn);
}
const text = JSON.stringify({ home, files, sshAgent: process.env.SSH_AUTH_SOCK });
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], text);
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`,
    );
    const ask = async (env: Record<string, string>) => {
      const executor = new LocalCliExecutor({ commands: { codex }, env: { PATH: process.env.PATH, ...env } });
      let answer = '';
      for await (const event of executor.exec({ provider: 'codex', prompt: 'Hello' })) {
        if (event.type === 'done') answer = event.finalText ?? '';
      }
      return JSON.parse(answer) as { home: string; files: string[]; sshAgent?: string };
    };

    const seen = await ask({ HOME: dir, SSH_AUTH_SOCK: join(dir, 'agent') });
    expect(seen.files).toEqual(['auth.json', 'installation_id']);
    expect(seen.sshAgent).toBeUndefined();
    expect(existsSync(seen.home)).toBe(false);
    expect((await lstat(join(codexHome, 'auth.json'))).isFile()).toBe(true);
    expect(await readFile(join(codexHome, 'auth.json'), 'utf8')).toBe('renewed');
    expect(await readFile(join(codexHome, 'AGENTS.md'), 'utf8')).toBe('before');

    // A host with an API key has no sign-in to link to.
    const withKey = await ask({ CODEX_HOME: join(dir, 'new-home'), CODEX_API_KEY: 'api-key-fixture-aaaa' });
    expect(withKey.files).toEqual([]);
  });

  it('serves status, models, usage, and streaming exec over a Unix domain socket with strict auth and scrubbing', async () => {
    const dir = await createSandbox();
    const cleanedLog = join(dir, 'agy-cleaned.txt');
    const envDump = join(dir, 'child-env.json');

    const codexBin = await makeExecutable(
      dir,
      'codex',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.177.4');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in');
  process.exit(0);
}
if (args[0] === 'app-server') {
  process.stdin.on('end', () => process.exit(0));
  let buf = '';
  process.stdin.on('data', (chunk) => {
    buf += chunk.toString();
    for (const line of buf.split('\\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        console.log(JSON.stringify({ id: 1, result: { userAgent: 'codex-cli/0.177.4', codexHome: process.env.CODEX_HOME } }));
      }
      if (msg.id === 2 && msg.method === 'model/list') {
        setTimeout(() => console.log(JSON.stringify({
          id: 2,
          result: {
            data: [{
              id: 'gpt-6.3-astra',
              displayName: 'GPT-6.3 Astra',
              isDefault: true,
              defaultReasoningEffort: 'high',
              supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
            }],
          },
        })), 40);
      }
      if (msg.id === 2 && msg.method === 'account/read') {
        setTimeout(() => console.log(JSON.stringify({
          id: 2,
          result: {
            account: { type: 'chatgpt', planType: 'pro' },
            workspaceRouting: { chatgptAccountId: 'acct-42' },
          },
        })), 40);
      }
      if (msg.id === 3 && msg.method === 'account/rateLimits/read') {
        setTimeout(() => console.log(JSON.stringify({
          id: 3,
          result: {
            accountId: 'acct-42',
            rateLimitsByLimitId: {
              codex: {
                planType: 'pro',
                rateLimitReachedType: null,
                primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1800000000 },
              },
            },
          },
        })), 40);
      }
    }
  });
  return;
}
if (args[0] === 'exec') {
  fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(process.env));
  const outIdx = args.indexOf('-o');
  const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
  const hasDocOverride = args.some((a) => a.includes('supports_websockets=false') && a.includes('http_headers={version="0.177.4"}'));
  const finalPayload = JSON.stringify({ ok: true, hasDocOverride, cwdFiles: fs.readdirSync(process.cwd()) });
  if (outFile) fs.writeFileSync(outFile, finalPayload);
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'intermediate chatter' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, reasoning_output_tokens: 2 } }));
  process.exit(0);
}
process.exit(1);
`,
    );

    const agyBin = await makeExecutable(
      dir,
      'agy',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.5.30');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--status') {
  console.log('Signed in as learner@example.com (Google OAuth).');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('\\rFetching available models...\\ngemini-4-neon-high\\tGemini 4 Neon (High)');
  process.exit(0);
}
if (args[0] === 'usage' && args[1] === '--json') {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.85, reset_time: '2026-12-20T00:00:00Z' }],
        }],
      },
    },
  }));
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'clean') {
  fs.writeFileSync(${JSON.stringify(cleanedLog)}, args[3] || '');
  process.exit(0);
}
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString(); });
process.stdin.on('end', () => {
  const input = JSON.parse(stdin.trim());
  if (input.event !== 'user') process.exit(2);
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-ephemeral-1234', init: { permission_mode: 'request-review' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Agy says hi' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ephemeral-1234', status: 'SUCCESS', response: 'Agy says hi', usage: { input_tokens: 40, output_tokens: 8, cache_read_tokens: 10, thinking_tokens: 3 } } }));
  process.exit(0);
});
`,
    );

    const codexHome = join(dir, 'codex-home');
    await writeFile(join(dir, 'placeholder'), '');
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'secret-tok', account_id: 'acct-42' } }),
    );

    const socketPath = join(dir, 'bridge.sock');
    const server = await startCliBridgeServer({
      listen: { socketPath },
      token: TOKEN,
      env: {
        PATH: process.env.PATH,
        CODEX_HOME: codexHome,
        OPENAI_API_KEY: 'api-key-fixture-aaaa',
        SIDEDOOR_CLI_BRIDGE_TOKEN: 'bridge-env-fixture-aaaa',
      },
      commands: { codex: codexBin, agy: agyBin },
      allowWebSearch: false,
      bindingSecret: Buffer.from('test-binding-secret-fixture-aaaa'),
    });
    servers.push(server);

    const client = new CliBridgeClient({ socketPath, token: TOKEN });
    const badClient = new CliBridgeClient({ socketPath, token: 'wrong-token-fixture-bbbb' });

    expect(await client.health()).toEqual({ ok: true, protocolVersion: 1 });
    await expect(badClient.status('codex')).rejects.toMatchObject({ code: 'unauthorized' });

    expect(await client.status('codex')).toEqual({
      provider: 'codex',
      readiness: 'ready',
      authMode: 'subscription',
      version: 'codex-cli 0.177.4',
      detail: null,
    });

    const codexModels = await client.models('codex');
    expect(codexModels.source).toBe('live');
    expect(codexModels.models[0]?.id).toBe('gpt-6.3-astra');

    const codexUsage = await client.usage('codex', { accountDomain: 'sotto' });
    expect(codexUsage.status).toBe('ready');
    expect(codexUsage.planLabel).toBe('pro');
    expect(codexUsage.accountBinding).toMatch(/^[a-f0-9]{64}$/);
    expect(codexUsage.windows[0]?.usedPercent).toBe(12);

    // Web search is forbidden by default server policy.
    await expect(
      client.exec({ provider: 'codex', prompt: 'search', useWebSearch: true }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Codex PDF attachment dynamically uses 0.177.4 HTTP override and isolates -o final answer.
    const codexResult = await client.exec({
      provider: 'codex',
      model: 'gpt-6.3-astra',
      prompt: 'Read page 1',
      attachments: [{ mimeType: 'image/jpeg', base64: TINY_JPEG_BASE64, documentPage: 1 }],
    });
    const parsedAnswer = JSON.parse(codexResult.content) as {
      ok: boolean;
      hasDocOverride: boolean;
      cwdFiles: string[];
    };
    expect(parsedAnswer).toEqual({ ok: true, hasDocOverride: true, cwdFiles: [] });
    expect(codexResult.usage).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 20,
      cacheWriteTokens: null,
      reasoningTokens: 2,
    });

    // Verify secrets were scrubbed from child environment.
    const childEnv = JSON.parse(await readFile(envDump, 'utf8')) as Record<string, string>;
    expect(childEnv.OPENAI_API_KEY).toBeUndefined();
    expect(childEnv.SIDEDOOR_CLI_BRIDGE_TOKEN).toBeUndefined();

    // Antigravity end-to-end: models, usage with HMAC binding (no raw email), exec + ephemeral cleanup.
    const agyModels = await client.models('agy');
    expect(agyModels.source).toBe('live');
    expect(agyModels.models[0]?.id).toBe('gemini-4-neon-high');

    const agyUsage = await client.usage('agy', { accountDomain: 'sotto' });
    expect(agyUsage.status).toBe('ready');
    expect(agyUsage.accountBinding).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(agyUsage)).not.toContain('learner@example.com');
    expect(agyUsage.windows[0]?.usedPercent).toBe(15);

    const agyResult = await client.exec({
      provider: 'agy',
      model: 'gemini-4-neon-high',
      prompt: 'Say hi',
    });
    expect(agyResult.content).toBe('Agy says hi');
    expect(agyResult.usage.reasoningTokens).toBe(3);
    expect(await readFile(cleanedLog, 'utf8')).toBe('conv-ephemeral-1234');
  });

  it('persists newer Claude OAuth refresh tokens atomically and kills child processes on client abort over HTTP', async () => {
    const dir = await createSandbox();
    const claudeHome = join(dir, 'claude-home');
    const startedFile = join(dir, 'slow-started');
    await mkdir(claudeHome, { recursive: true });
    const credsPath = join(claudeHome, '.credentials.json');
    await writeFile(
      credsPath,
      JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshTokenExpiresAt: 1000 } }),
    );

    const claudeBin = await makeExecutable(
      dir,
      'claude',
      `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log('Authenticated'); process.exit(0); }
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString(); });
process.stdin.on('end', () => {
  if (stdin.includes('SLOW_ABORT')) {
    fs.writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));
    setInterval(() => {}, 1000);
    return;
  }
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  if (cfg) {
    fs.writeFileSync(
      path.join(cfg, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'refreshed-token', refreshTokenExpiresAt: 2000 } }),
    );
  }
  console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Claude OK' }] } }));
  console.log(JSON.stringify({ type: 'result', result: 'Claude OK', usage: { input_tokens: 10, output_tokens: 5 } }));
  process.exit(0);
});
`,
    );

    const server = await startCliBridgeServer({
      listen: { host: '127.0.0.1', port: 0 },
      token: TOKEN,
      env: { PATH: process.env.PATH, CLAUDE_HOME: claudeHome },
      commands: { claude: claudeBin, 'claude-code': claudeBin } as Record<string, string>,
      keepaliveIntervalMs: 50,
    });
    servers.push(server);

    const client = new CliBridgeClient({ url: server.endpoint, token: TOKEN });

    const res = await client.exec({
      provider: 'claude-code',
      model: 'sonnet',
      prompt: 'Quick reply',
    });
    expect(res.content).toBe('Claude OK');
    const persisted = JSON.parse(await readFile(credsPath, 'utf8')) as {
      claudeAiOauth: { accessToken: string; refreshTokenExpiresAt: number };
    };
    expect(persisted.claudeAiOauth).toEqual({
      accessToken: 'refreshed-token',
      refreshTokenExpiresAt: 2000,
    });

    // Abort mid-stream while receiving ping keepalives and confirm host child terminates.
    const controller = new AbortController();
    const seenPings: number[] = [];
    const pending = (async () => {
      for await (const event of client.streamExec(
        { provider: 'claude-code', model: 'sonnet', prompt: 'SLOW_ABORT' },
        controller.signal,
      )) {
        if (event.type === 'ping') {
          seenPings.push(1);
          if (existsSync(startedFile)) controller.abort(new Error('Client cancelled'));
        }
      }
    })();

    await expect(pending).rejects.toBeInstanceOf(CliBridgeError);
    expect(seenPings.length).toBeGreaterThan(0);

    const childPid = Number(await readFile(startedFile, 'utf8'));
    let alive = true;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alive).toBe(false);
  });

  it('refuses non-loopback bind without opt-in and rejects Codex PDFs on versions < 0.160.0', async () => {
    const dir = await createSandbox();
    await expect(
      startCliBridgeServer({ listen: { host: '0.0.0.0', port: 0 }, token: TOKEN }),
    ).rejects.toThrow(/non-loopback/);

    const oldCodex = await makeExecutable(
      dir,
      'codex',
      `if (process.argv[2] === '--version') { console.log('codex-cli 0.159.0'); process.exit(0); } process.exit(1);`,
    );
    const executor = new LocalCliExecutor({
      env: { PATH: process.env.PATH },
      commands: { codex: oldCodex },
    });
    const run = async () => {
      for await (const event of executor.exec({
        provider: 'codex',
        prompt: 'PDF',
        attachments: [{ mimeType: 'image/jpeg', base64: TINY_JPEG_BASE64, documentPage: 1 }],
      })) {
        void event;
      }
    };
    await expect(run()).rejects.toThrow(/requires Codex CLI >= 0\.160\.0/);
  });
});
