import { describe, expect, it } from 'vitest';
import {
  CliBridgeError,
  buildAgySettingsJson,
  buildCliInvocationSpec,
  configurationDigest,
  decodeCliAttachments,
  parseAgyModelsOutput,
  parseAgyUsageJson,
  parseCliBridgeArgs,
  parseCodexVersion,
  resolveCliBridgeConfig,
  validateCliModelId,
} from '../../../src/runtime/cli-bridge';

const TINY_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString('base64');

const TINY_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');

describe('cli-bridge invocation and parsing', () => {
  it('validates CLI model identifiers and rejects flag-like prefixes', () => {
    expect(validateCliModelId('gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(validateCliModelId('gemini-4-neon-high')).toBe('gemini-4-neon-high');
    expect(() => validateCliModelId('--dangerously-skip-permissions')).toThrow(CliBridgeError);
    expect(() => validateCliModelId('model with spaces')).toThrow(CliBridgeError);
  });

  it('accepts Codex versions >= 0.160.0 for HTTP document transport and rejects older versions', () => {
    expect(parseCodexVersion('codex-cli 0.160.0')).toEqual({
      version: '0.160.0',
      supportsDocumentHttp: true,
    });
    expect(parseCodexVersion('codex-cli 0.177.4')).toEqual({
      version: '0.177.4',
      supportsDocumentHttp: true,
    });
    expect(parseCodexVersion('codex-cli 1.0.0-beta.1')).toEqual({
      version: '1.0.0-beta.1',
      supportsDocumentHttp: true,
    });
    expect(parseCodexVersion('codex-cli 0.159.9')).toEqual({
      version: '0.159.9',
      supportsDocumentHttp: false,
    });
    expect(parseCodexVersion('unknown 0.177.4')).toBeNull();
  });

  it('validates attachment magic bytes against declared MIME types', () => {
    const decoded = decodeCliAttachments([
      { mimeType: 'image/png', base64: TINY_PNG_BASE64 },
      { mimeType: 'image/jpeg', base64: TINY_JPEG_BASE64, documentPage: 1 },
    ]);
    expect(decoded.map((item) => item.name)).toEqual(['image-0.png', 'image-1.jpeg']);
    expect(decoded[1]?.documentPage).toBe(1);

    expect(() => decodeCliAttachments([{ mimeType: 'image/png', base64: TINY_JPEG_BASE64 }])).toThrow(
      /do not match declared MIME type/,
    );
    expect(() => decodeCliAttachments([{ mimeType: 'image/png', base64: 'not!valid!base64' }])).toThrow(
      /not valid base64/,
    );
  });

  it('builds locked-down invocations for claude-code, codex, and agy', () => {
    const claude = buildCliInvocationSpec({
      provider: 'claude-code',
      model: 'sonnet',
      effort: 'high',
      systemPrompt: 'Be concise.',
      prompt: 'Hello',
      useWebSearch: false,
    });
    expect(claude.command).toBe('claude');
    expect(claude.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--safe-mode',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--tools',
        '',
        '--permission-mode',
        'dontAsk',
        '--model',
        'sonnet',
        '--effort',
        'high',
      ]),
    );
    expect(claude.stripEnvKeys).toEqual(
      expect.arrayContaining(['CLAUDECODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']),
    );

    const codex = buildCliInvocationSpec(
      {
        provider: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'medium',
        systemPrompt: 'Grade this sentence.',
        prompt: 'Hola mundo',
      },
      { outputFile: '/tmp/answer.txt', schemaFile: '/tmp/schema.json' },
    );
    expect(codex.command).toBe('codex');
    expect(codex.args).toEqual(
      expect.arrayContaining([
        'exec',
        '--json',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '-s',
        'read-only',
        'mcp_servers={}',
        'web_search="disabled"',
        'skills.bundled.enabled=false',
        'skills.include_instructions=false',
        '-o',
        '/tmp/answer.txt',
        '--output-schema',
        '/tmp/schema.json',
        '-m',
        'gpt-6.3-astra',
      ]),
    );
    const disabled = codex.args.filter((_, index) => codex.args[index - 1] === '--disable');
    expect(disabled.sort()).toEqual([
      'apps',
      'goals',
      'hooks',
      'image_generation',
      'multi_agent',
      'plugins',
      'remote_plugin',
      'shell_snapshot',
      'shell_tool',
      'unified_exec',
      'view_image',
    ]);
    expect(codex.args).not.toContain('--enable');

    const agy = buildCliInvocationSpec(
      {
        provider: 'agy',
        model: 'gemini-4-neon-high',
        prompt: 'Reply with OK.',
      },
      { agySettingsFile: '/tmp/agy-settings.json' },
    );
    expect(agy.command).toBe('agy');
    expect(agy.args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--settings',
      '/tmp/agy-settings.json',
      '--model',
      'gemini-4-neon-high',
    ]);
    expect(JSON.parse(agy.stdin)).toEqual({
      event: 'user',
      message: { content: 'Reply with OK.' },
    });
    expect(JSON.parse(agy.agySettingsJson!)).toEqual({
      permissions: {
        allow: [],
        deny: [
          'command(*)',
          'read_file(*)',
          'write_file(*)',
          'read_url(*)',
          'execute_url(*)',
          'download_url(*)',
          'mcp(*)',
        ],
      },
    });
    expect(JSON.parse(buildAgySettingsJson(true)).permissions.deny).not.toContain('read_url(*)');
  });

  it('fails closed on unsupported agy attachments and conflicting agy effort suffixes', () => {
    expect(() =>
      buildCliInvocationSpec({
        provider: 'agy',
        model: 'gemini-4-neon-high',
        prompt: 'Describe image',
        attachments: [{ mimeType: 'image/png', base64: TINY_PNG_BASE64 }],
      }),
    ).toThrow(/does not support image or PDF attachments/);

    expect(() =>
      buildCliInvocationSpec({
        provider: 'agy',
        model: 'gemini-4-neon-high',
        effort: 'low',
        prompt: 'Mismatch',
      }),
    ).toThrow(/Conflicting Antigravity effort/);
  });

  it('computes stable configuration digests reflecting model and policy', () => {
    const a = configurationDigest({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' });
    const b = configurationDigest({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' });
    const c = configurationDigest({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'low' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('parses agy models output with CR/ANSI spinner frames stripped', () => {
    const raw =
      '\r\x1b[2KFetching available models...\n' +
      'gemini-4-neon-high\tGemini 4 Neon (High)\n' +
      'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n';
    expect(parseAgyModelsOutput(raw)).toEqual([
      {
        id: 'gemini-4-neon-high',
        name: 'Gemini 4 Neon (High)',
        isDefault: true,
        defaultEffort: 'high',
        effortOptions: [],
      },
      {
        id: 'claude-opus-5-5-medium',
        name: 'Claude Opus 5.5 (Medium)',
        isDefault: false,
        defaultEffort: 'medium',
        effortOptions: [],
      },
    ]);
  });

  it('parses agy usage JSON buckets into normalized usage windows', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.91,
                  reset_time: '2026-12-20T21:06:12Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0,
                  reset_time: '2026-12-15T04:43:04Z',
                },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsageJson(raw);
    expect(parsed.limitReached).toBe(true);
    expect(parsed.windows).toEqual([
      {
        id: 'gemini-weekly',
        label: 'Gemini Models: Weekly Limit Remaining',
        usedPercent: 9,
        resetAt: '2026-12-20T21:06:12Z',
        limitWindowSeconds: 604800,
        subscriptionScope: 'model',
        subscriptionModel: 'Gemini Models',
      },
      {
        id: 'gemini-5h',
        label: 'Gemini Models: Five Hour Limit Remaining',
        usedPercent: 100,
        resetAt: '2026-12-15T04:43:04Z',
        limitWindowSeconds: 18000,
        subscriptionScope: 'model',
        subscriptionModel: 'Gemini Models',
      },
    ]);
  });

  it('parses CLI bridge args and fails closed on ambiguous environment configuration', () => {
    expect(parseCliBridgeArgs(['--help']).help).toBe(true);
    expect(parseCliBridgeArgs(['--socket', '/tmp/s.sock', '--providers', 'codex,agy'])).toMatchObject({
      socketPath: '/tmp/s.sock',
      providers: ['codex', 'agy'],
      allowWebSearch: false,
    });
    expect(() => parseCliBridgeArgs(['--socket', '/tmp/s.sock', '--port', '4319'])).toThrow(/not both/);
    expect(() => parseCliBridgeArgs(['--providers', 'unknown'])).toThrow(/Invalid --providers/);

    expect(resolveCliBridgeConfig({})).toBeNull();
    expect(() =>
      resolveCliBridgeConfig({
        SIDEDOOR_CLI_BRIDGE_SOCKET: '/tmp/a.sock',
        SIDEDOOR_CLI_BRIDGE_URL: 'http://127.0.0.1:4319',
        SIDEDOOR_CLI_BRIDGE_TOKEN: 'test-token-value-aaaa',
      }),
    ).toThrow(/only one of/);
    expect(() =>
      resolveCliBridgeConfig({
        SIDEDOOR_CLI_BRIDGE_URL: 'http://127.0.0.1:4319',
      }),
    ).toThrow(/without SIDEDOOR_CLI_BRIDGE_TOKEN/);
  });
});
