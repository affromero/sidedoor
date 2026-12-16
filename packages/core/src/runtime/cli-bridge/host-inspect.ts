import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { modelPresets } from '../../ai/configuration/model-presets';
import { ProcessExecutionError, ProcessRunner } from '../process/process';
import {
  acquireClaudeConfigLease,
  computeAccountBinding,
  parseAgyAccountIdentity,
  parseClaudeAuthStatus,
  readCodexAuthInfo,
  resolveClaudeCredentialsPath,
  resolveCodexHome,
  scrubBridgeEnvironment,
} from './credentials';
import {
  CLI_EFFORT_LEVELS,
  type CliAuthMode,
  type CliBridgeProvider,
  type CliEffortLevel,
  type CliModelOption,
  type CliModelsResponse,
  type CliStatusResponse,
  type CliUsageResponse,
  type CliUsageWindow,
} from './protocol';

const PROBE_TIMEOUT_MS = 10_000;
const USAGE_TIMEOUT_MS = 10_000;
const AGY_SUFFIX_EFFORT = /-(low|medium|high|xhigh|max)$/;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

export type CliCommandMap = Partial<Record<CliBridgeProvider, string>>;

export interface InspectOptions {
  env: Readonly<Record<string, string | undefined>>;
  runner: ProcessRunner;
  commands?: CliCommandMap;
  bindingSecret: Buffer;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export type CustomUsageProber = (
  provider: CliBridgeProvider,
  accountDomain: string,
  signal?: AbortSignal,
) => Promise<CliUsageResponse>;

function executableFor(provider: CliBridgeProvider, commands?: CliCommandMap): string {
  const override = commands?.[provider];
  if (override) return override;
  if (provider === 'claude-code') return 'claude';
  if (provider === 'codex') return 'codex';
  return 'agy';
}

function isEffortLevel(value: unknown): value is CliEffortLevel {
  return typeof value === 'string' && (CLI_EFFORT_LEVELS as readonly string[]).includes(value);
}

async function runProbeCommand(
  runner: ProcessRunner,
  command: string,
  args: readonly string[],
  environment: Record<string, string>,
  options: {
    timeoutMs?: number;
    input?: string;
    signal?: AbortSignal;
    replyIds?: readonly number[];
  } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string; startFailed: boolean }> {
  let stdout = '';
  let stderr = '';
  const pending = new Set(options.replyIds);
  let lineStart = 0;
  try {
    for await (const chunk of runner.stream({
      command,
      args,
      environment,
      input: options.input,
      keepInputOpen: pending.size > 0,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxOutputBytes: 2 * 1024 * 1024,
      signal: options.signal,
    })) {
      if (chunk.channel === 'stderr') {
        stderr += chunk.text;
        continue;
      }
      stdout += chunk.text;
      if (!pending.size) continue;
      // Codex may exit on EOF before outstanding JSON-RPC replies are flushed.
      let end: number;
      while ((end = stdout.indexOf('\n', lineStart)) !== -1) {
        const line = stdout.slice(lineStart, end);
        lineStart = end + 1;
        try {
          const reply: unknown = JSON.parse(line);
          if (
            reply &&
            typeof reply === 'object' &&
            'id' in reply &&
            typeof reply.id === 'number' &&
            ('result' in reply || 'error' in reply)
          ) {
            if (reply.id === 1 && 'error' in reply) {
              return { ok: false, stdout: '', stderr: 'Codex initialization failed.', startFailed: false };
            }
            pending.delete(reply.id);
          }
        } catch {
          // Ignore non-protocol output.
        }
      }
      if (!pending.size) break;
    }
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim(), startFailed: false };
  } catch (error) {
    if (error instanceof ProcessExecutionError && error.code === 'start_failed') {
      return {
        ok: false,
        stdout: stdout.trim(),
        stderr: 'CLI executable could not be started.',
        startFailed: true,
      };
    }
    return {
      ok: false,
      stdout: stdout.trim(),
      stderr: stderr.trim() || 'CLI probe failed.',
      startFailed: false,
    };
  }
}

export async function inspectCliStatus(
  provider: CliBridgeProvider,
  options: InspectOptions,
): Promise<CliStatusResponse> {
  const command = executableFor(provider, options.commands);
  const envKeys =
    provider === 'claude-code'
      ? ['CLAUDE_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']
      : provider === 'codex'
        ? ['CODEX_HOME', 'CODEX_API_KEY']
        : ['AGY_HOME', 'ANTIGRAVITY_HOME'];
  const baseEnv = scrubBridgeEnvironment(options.env, envKeys, ['CLAUDECODE']);

  const versionResult = await runProbeCommand(options.runner, command, ['--version'], baseEnv, {
    signal: options.signal,
  });
  if (versionResult.startFailed) {
    return {
      provider,
      readiness: 'not_installed',
      authMode: 'unknown',
      version: null,
      detail: `${command} CLI is not installed on the host.`,
    };
  }
  if (!versionResult.ok) {
    return {
      provider,
      readiness: 'unreachable',
      authMode: 'unknown',
      version: null,
      detail: versionResult.stderr || `${command} --version failed.`,
    };
  }

  const version = versionResult.stdout.split(/\r?\n/)[0]?.trim() || null;

  if (provider === 'claude-code') {
    const lease = await acquireClaudeConfigLease(options.env, baseEnv);
    try {
      const auth = await runProbeCommand(options.runner, command, ['auth', 'status'], lease.env, {
        signal: options.signal,
      });
      const hasApiKey = Boolean(
        options.env.ANTHROPIC_API_KEY?.trim() || options.env.ANTHROPIC_AUTH_TOKEN?.trim(),
      );
      const authMode: CliAuthMode = hasApiKey ? 'api_key' : auth.ok ? 'subscription' : 'unknown';
      return {
        provider,
        readiness: auth.ok ? 'ready' : 'not_authenticated',
        authMode,
        version,
        detail: auth.ok ? null : auth.stderr || auth.stdout || 'Claude Code is not authenticated.',
      };
    } finally {
      lease.release();
    }
  }

  if (provider === 'codex') {
    const info = readCodexAuthInfo(options.env);
    const auth = await runProbeCommand(options.runner, command, ['login', 'status'], baseEnv, {
      signal: options.signal,
    });
    return {
      provider,
      readiness: auth.ok ? 'ready' : 'not_authenticated',
      authMode: info.authMode,
      version,
      detail: auth.ok ? null : auth.stderr || auth.stdout || 'Codex is not authenticated.',
    };
  }

  const auth = await runProbeCommand(options.runner, command, ['login', '--status'], baseEnv, {
    signal: options.signal,
  });
  return {
    provider,
    readiness: auth.ok ? 'ready' : 'not_authenticated',
    authMode: auth.ok ? 'subscription' : 'unknown',
    version,
    detail: auth.ok ? null : auth.stderr || auth.stdout || 'Antigravity CLI is not authenticated.',
  };
}

function curatedModelOptions(provider: CliBridgeProvider): CliModelOption[] {
  const presets = modelPresets(provider);
  const defaultEfforts: CliEffortLevel[] =
    provider === 'claude-code'
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : provider === 'codex'
        ? ['low', 'medium', 'high', 'xhigh']
        : [];
  return presets.map((preset, index) => {
    const suffix = provider === 'agy' ? AGY_SUFFIX_EFFORT.exec(preset.id)?.[1] : undefined;
    return {
      id: preset.id,
      name: preset.displayName,
      isDefault: index === 0,
      defaultEffort: isEffortLevel(suffix) ? suffix : null,
      effortOptions: provider === 'agy' ? [] : defaultEfforts,
    };
  });
}

function readClaudeSettings(env: Readonly<Record<string, string | undefined>>): {
  defaultModel: string | null;
  defaultEffort: CliEffortLevel | null;
} {
  const base = env.CLAUDE_CONFIG_DIR?.trim() || env.CLAUDE_HOME?.trim() || join(homedir(), '.claude');
  const settingsPath = join(base, 'settings.json');
  if (!existsSync(settingsPath)) return { defaultModel: null, defaultEffort: null };
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    const model = [parsed.model, parsed.defaultModel, parsed.modelName].find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    const effort = [parsed.effortLevel, parsed.effort].find(isEffortLevel);
    return { defaultModel: model?.trim() ?? null, defaultEffort: effort ?? null };
  } catch {
    return { defaultModel: null, defaultEffort: null };
  }
}

export function parseAgyModelsOutput(stdout: string): CliModelOption[] {
  const models: CliModelOption[] = [];
  const seen = new Set<string>();
  const cleaned = stdout.replace(ANSI_ESCAPE, '');
  for (const rawLine of cleaned.split('\n')) {
    // Strip CR-rewritten spinner prefixes, keeping only the final segment on the line.
    const segment = rawLine.split('\r').pop()?.trim() ?? '';
    if (!segment || segment.startsWith('Fetching available models')) continue;
    const parts = segment.split('\t').map((part) => part.trim());
    const id = parts[0];
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = parts[1] || id;
    const suffix = AGY_SUFFIX_EFFORT.exec(id)?.[1];
    models.push({
      id,
      name,
      isDefault: models.length === 0,
      defaultEffort: isEffortLevel(suffix) ? suffix : null,
      effortOptions: [],
    });
  }
  return models;
}

async function discoverCodexAppServerModels(
  command: string,
  environment: Record<string, string>,
  runner: ProcessRunner,
  signal?: AbortSignal,
): Promise<CliModelOption[]> {
  const initRequest = JSON.stringify({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'sidedoor-cli-bridge', version: '1.0.0' } },
  });
  const listRequest = JSON.stringify({ id: 2, method: 'model/list', params: { limit: 100 } });
  const result = await runProbeCommand(runner, command, ['app-server'], environment, {
    replyIds: [2],
    input: `${initRequest}\n${listRequest}\n`,
    timeoutMs: 8_000,
    signal,
  });
  const offerings: CliModelOption[] = [];
  const seen = new Set<string>();
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    let parsed: { id?: unknown; result?: { data?: unknown[] }; error?: { message?: unknown } };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    if (parsed.id !== 2) continue;
    if (parsed.error) {
      throw new Error(
        typeof parsed.error.message === 'string' ? parsed.error.message : 'Codex model/list failed',
      );
    }
    for (const rawEntry of parsed.result?.data ?? []) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as Record<string, unknown>;
      if (entry.hidden === true) continue;
      const id =
        typeof entry.model === 'string' && entry.model.trim()
          ? entry.model.trim()
          : typeof entry.id === 'string' && entry.id.trim()
            ? entry.id.trim()
            : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const effortOptions = Array.isArray(entry.supportedReasoningEfforts)
        ? entry.supportedReasoningEfforts
            .map((item) =>
              item && typeof item === 'object'
                ? (item as { reasoningEffort?: unknown }).reasoningEffort
                : null,
            )
            .filter(isEffortLevel)
        : [];
      const defaultEffort = isEffortLevel(entry.defaultReasoningEffort) ? entry.defaultReasoningEffort : null;
      offerings.push({
        id,
        name:
          typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : id,
        isDefault: entry.isDefault === true,
        defaultEffort,
        effortOptions,
      });
    }
  }
  if (offerings.length === 0) {
    throw new Error(result.stderr || 'Codex app-server returned no models.');
  }
  return offerings;
}

export async function inspectCliModels(
  provider: CliBridgeProvider,
  options: InspectOptions,
): Promise<CliModelsResponse> {
  const status = await inspectCliStatus(provider, options);
  const command = executableFor(provider, options.commands);

  if (provider === 'claude-code') {
    const settings = readClaudeSettings(options.env);
    const models = curatedModelOptions('claude-code');
    if (settings.defaultModel && !models.some((item) => item.id === settings.defaultModel)) {
      models.unshift({
        id: settings.defaultModel,
        name: settings.defaultModel,
        isDefault: true,
        defaultEffort: settings.defaultEffort,
        effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
    }
    return {
      provider,
      version: status.version,
      source: 'configured',
      defaultModel: settings.defaultModel ?? models[0]?.id ?? null,
      defaultEffort: settings.defaultEffort,
      models,
      error: status.readiness === 'ready' ? null : status.detail,
    };
  }

  if (status.readiness !== 'ready') {
    const models = curatedModelOptions(provider);
    return {
      provider,
      version: status.version,
      source: 'curated',
      defaultModel: models[0]?.id ?? null,
      defaultEffort: models[0]?.defaultEffort ?? null,
      models,
      error: status.detail ?? `${provider} is ${status.readiness.replaceAll('_', ' ')}.`,
    };
  }

  if (provider === 'codex') {
    const env = scrubBridgeEnvironment(options.env, ['CODEX_HOME', 'CODEX_API_KEY'], ['OPENAI_API_KEY']);
    try {
      const models = await discoverCodexAppServerModels(command, env, options.runner, options.signal);
      const selected = models.find((item) => item.isDefault) ?? models[0] ?? null;
      return {
        provider,
        version: status.version,
        source: 'live',
        defaultModel: selected?.id ?? null,
        defaultEffort: selected?.defaultEffort ?? null,
        models,
        error: null,
      };
    } catch {
      const models = curatedModelOptions('codex');
      return {
        provider,
        version: status.version,
        source: 'curated',
        defaultModel: models[0]?.id ?? null,
        defaultEffort: null,
        models,
        error: 'Codex model discovery failed.',
      };
    }
  }

  const env = scrubBridgeEnvironment(options.env, ['AGY_HOME', 'ANTIGRAVITY_HOME']);
  const result = await runProbeCommand(options.runner, command, ['models'], env, {
    signal: options.signal,
  });
  const live = result.ok ? parseAgyModelsOutput(result.stdout) : [];
  if (live.length > 0) {
    return {
      provider: 'agy',
      version: status.version,
      source: 'live',
      defaultModel: live[0]?.id ?? null,
      defaultEffort: live[0]?.defaultEffort ?? null,
      models: live,
      error: null,
    };
  }
  const curated = curatedModelOptions('agy');
  return {
    provider: 'agy',
    version: status.version,
    source: 'curated',
    defaultModel: curated[0]?.id ?? null,
    defaultEffort: curated[0]?.defaultEffort ?? null,
    models: curated,
    error: result.stderr || 'Antigravity model discovery returned no models.',
  };
}

export function parseAgyUsageJson(raw: string): {
  windows: CliUsageWindow[];
  limitReached: boolean;
} {
  const parsed = JSON.parse(raw) as {
    status?: unknown;
    command?: {
      data?: {
        groups?: Array<{
          name?: unknown;
          buckets?: Array<{
            id?: unknown;
            name?: unknown;
            window?: unknown;
            remaining_fraction?: unknown;
            reset_time?: unknown;
          }>;
        }>;
      };
    };
  };
  if (parsed.status !== 'SUCCESS') {
    throw new Error('agy usage did not report SUCCESS');
  }
  const windows: CliUsageWindow[] = [];
  let limitReached = false;
  for (const group of parsed.command?.data?.groups ?? []) {
    const groupName = typeof group.name === 'string' && group.name.trim() ? group.name.trim() : 'Antigravity';
    for (const bucket of group.buckets ?? []) {
      const fraction = typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : null;
      if (fraction === null || !Number.isFinite(fraction)) continue;
      const usedPercent = Math.min(100, Math.max(0, Math.round((1 - fraction) * 100)));
      if (usedPercent >= 100) limitReached = true;
      const windowKey = typeof bucket.window === 'string' ? bucket.window : '';
      const limitWindowSeconds =
        windowKey === 'weekly' ? 7 * 24 * 3600 : windowKey === '5h' ? 5 * 3600 : null;
      const id =
        typeof bucket.id === 'string' && bucket.id.trim()
          ? bucket.id.trim()
          : `${groupName}-${windowKey || windows.length}`;
      const label =
        typeof bucket.name === 'string' && bucket.name.trim()
          ? `${groupName}: ${bucket.name.trim()}`
          : groupName;
      const resetAt =
        typeof bucket.reset_time === 'string' && bucket.reset_time.trim() ? bucket.reset_time.trim() : null;
      windows.push({
        id,
        label,
        usedPercent,
        resetAt,
        limitWindowSeconds,
        subscriptionScope: 'model',
        subscriptionModel: groupName,
      });
    }
  }
  return { windows, limitReached };
}

async function inspectCodexUsage(
  options: InspectOptions,
  accountDomain: string,
  refreshedAt: string,
): Promise<CliUsageResponse> {
  if (options.env.CODEX_API_KEY?.trim()) {
    return {
      provider: 'codex',
      status: 'unavailable',
      authMode: 'api_key',
      planLabel: null,
      accountBinding: null,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: 'Codex is authenticated with an API key rather than a subscription.',
    };
  }
  const command = executableFor('codex', options.commands);
  const env = scrubBridgeEnvironment(options.env, ['CODEX_HOME', 'CODEX_API_KEY'], ['OPENAI_API_KEY']);
  const initRequest = JSON.stringify({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'sidedoor-cli-bridge', version: '1.0.0' } },
  });
  const accountRequest = JSON.stringify({ id: 2, method: 'account/read', params: {} });
  const rateLimitsRequest = JSON.stringify({ id: 3, method: 'account/rateLimits/read', params: {} });

  const rpc = await runProbeCommand(options.runner, command, ['app-server'], env, {
    replyIds: [2, 3],
    input: `${initRequest}\n${accountRequest}\n${rateLimitsRequest}\n`,
    timeoutMs: USAGE_TIMEOUT_MS,
    signal: options.signal,
  });

  let accountType: string | null = null;
  let accountId: string | null = null;
  let planLabel: string | null = null;
  let codexHome = resolveCodexHome(options.env);
  let limitReached = false;
  const windows: CliUsageWindow[] = [];

  const pushCodexWindow = (
    id: string,
    label: string,
    raw: unknown,
    scope: 'account' | 'model',
    model: string | null,
  ) => {
    if (!raw || typeof raw !== 'object') return;
    const entry = raw as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
    if (typeof entry.usedPercent !== 'number' || !Number.isFinite(entry.usedPercent)) return;
    const usedPercent = Math.min(100, Math.max(0, Math.round(entry.usedPercent)));
    if (usedPercent >= 100) limitReached = true;
    const limitWindowSeconds =
      typeof entry.windowDurationMins === 'number' && entry.windowDurationMins > 0
        ? Math.round(entry.windowDurationMins * 60)
        : null;
    const resetAt =
      typeof entry.resetsAt === 'number' && Number.isFinite(entry.resetsAt)
        ? new Date(entry.resetsAt * 1000).toISOString()
        : null;
    windows.push({
      id,
      label,
      usedPercent,
      resetAt,
      limitWindowSeconds,
      subscriptionScope: scope,
      subscriptionModel: model,
    });
  };

  for (const line of rpc.stdout.split('\n')) {
    if (!line.trim()) continue;
    let parsed: { id?: unknown; result?: Record<string, unknown> };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    if (parsed.id === 1 && parsed.result) {
      if (typeof parsed.result.codexHome === 'string' && parsed.result.codexHome.trim()) {
        codexHome = parsed.result.codexHome.trim();
      }
    }
    if (parsed.id === 2 && parsed.result) {
      const account = parsed.result.account as { type?: unknown; planType?: unknown } | undefined;
      if (typeof account?.type === 'string') accountType = account.type;
      if (typeof account?.planType === 'string') planLabel = account.planType;
      const routing = parsed.result.workspaceRouting as { chatgptAccountId?: unknown } | undefined;
      if (typeof routing?.chatgptAccountId === 'string' && routing.chatgptAccountId.trim()) {
        accountId = routing.chatgptAccountId.trim();
      }
    }
    if (parsed.id === 3 && parsed.result) {
      if (typeof parsed.result.accountId === 'string' && parsed.result.accountId.trim()) {
        accountId = parsed.result.accountId.trim();
      }
      const byLimit = parsed.result.rateLimitsByLimitId as
        Record<string, Record<string, unknown>> | undefined;
      const entries =
        byLimit && Object.keys(byLimit).length > 0
          ? Object.entries(byLimit)
          : parsed.result.rateLimits && typeof parsed.result.rateLimits === 'object'
            ? [['codex', parsed.result.rateLimits as Record<string, unknown>] as const]
            : [];
      for (const [limitKey, snapshot] of entries) {
        if (typeof snapshot.planType === 'string' && !planLabel) planLabel = snapshot.planType;
        if (snapshot.spendControlReached === true || snapshot.rateLimitReachedType !== null) {
          if (snapshot.rateLimitReachedType !== undefined && snapshot.rateLimitReachedType !== null) {
            limitReached = true;
          }
        }
        const modelSlug =
          typeof snapshot.normalModelSlug === 'string' && snapshot.normalModelSlug.trim()
            ? snapshot.normalModelSlug.trim()
            : null;
        const scope: 'account' | 'model' = modelSlug ? 'model' : 'account';
        const prefix =
          typeof snapshot.limitName === 'string' && snapshot.limitName.trim()
            ? snapshot.limitName.trim()
            : limitKey;
        pushCodexWindow(`${limitKey}-primary`, `${prefix} primary`, snapshot.primary, scope, modelSlug);
        pushCodexWindow(`${limitKey}-secondary`, `${prefix} secondary`, snapshot.secondary, scope, modelSlug);
      }
    }
  }

  const authMode: CliAuthMode =
    accountType === 'chatgpt' ? 'subscription' : accountType === 'apiKey' ? 'api_key' : 'unknown';
  const accountBinding =
    authMode === 'subscription' && accountId
      ? computeAccountBinding(options.bindingSecret, 'codex', accountDomain, `${accountId}:${codexHome}`)
      : null;

  if (authMode !== 'subscription') {
    return {
      provider: 'codex',
      status: 'unavailable',
      authMode,
      planLabel,
      accountBinding,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: rpc.stderr || 'Codex subscription status is unavailable on the host.',
    };
  }

  return {
    provider: 'codex',
    status: windows.length > 0 ? 'ready' : 'error',
    authMode: 'subscription',
    planLabel,
    accountBinding,
    windows,
    limitReached,
    subscriptionIncomplete: windows.length === 0,
    refreshedAt,
    error: windows.length > 0 ? null : rpc.stderr || 'Codex app-server returned no rate limit windows.',
  };
}

async function inspectClaudeUsage(
  options: InspectOptions,
  accountDomain: string,
  refreshedAt: string,
): Promise<CliUsageResponse> {
  if (
    options.env.ANTHROPIC_API_KEY?.trim() ||
    options.env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    options.env.ANTHROPIC_BASE_URL?.trim()
  ) {
    return {
      provider: 'claude-code',
      status: 'unavailable',
      authMode: 'api_key',
      planLabel: null,
      accountBinding: null,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: 'Claude Code is configured with API credentials rather than subscription OAuth.',
    };
  }
  const command = executableFor('claude-code', options.commands);
  const baseEnv = scrubBridgeEnvironment(
    options.env,
    ['CLAUDE_HOME', 'CLAUDE_CONFIG_DIR'],
    ['CLAUDECODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  );
  const authProbe = await runProbeCommand(options.runner, command, ['auth', 'status'], baseEnv, {
    signal: options.signal,
  });
  const authStatus = parseClaudeAuthStatus(authProbe.stdout);
  const accountBinding =
    authStatus.loggedIn && authStatus.accountIdentity
      ? computeAccountBinding(options.bindingSecret, 'claude-code', accountDomain, authStatus.accountIdentity)
      : null;

  const sharedPath = resolveClaudeCredentialsPath(options.env);
  if (!existsSync(sharedPath)) {
    return {
      provider: 'claude-code',
      status: 'unavailable',
      authMode: authStatus.authMode,
      planLabel: authStatus.subscriptionType,
      accountBinding,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: 'Claude Code credentials file is unavailable on the host.',
    };
  }
  let strippedJson: string;
  let planLabel: string | null = authStatus.subscriptionType;
  try {
    const parsed = JSON.parse(readFileSync(sharedPath, 'utf8')) as {
      claudeAiOauth?: Record<string, unknown>;
    };
    const oauth = parsed.claudeAiOauth;
    if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
      throw new Error('Claude Code OAuth accessToken is missing.');
    }
    if (!planLabel && typeof oauth.subscriptionType === 'string') {
      planLabel = oauth.subscriptionType;
    }
    // Strip refreshToken so usage lookups never rotate the host refresh token.
    strippedJson = JSON.stringify({
      claudeAiOauth: {
        accessToken: oauth.accessToken,
        expiresAt: oauth.expiresAt,
        scopes: oauth.scopes,
        subscriptionType: oauth.subscriptionType,
        rateLimitTier: oauth.rateLimitTier,
      },
    });
  } catch {
    return {
      provider: 'claude-code',
      status: 'unavailable',
      authMode: authStatus.authMode,
      planLabel,
      accountBinding,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: 'Claude Code OAuth credentials could not be read.',
    };
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'sidedoor-claude-usage-'));
  try {
    await writeFile(join(tempDir, '.credentials.json'), strippedJson, { mode: 0o600 });
    const env = scrubBridgeEnvironment(
      options.env,
      ['CLAUDE_HOME'],
      ['CLAUDECODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
    );
    env.CLAUDE_CONFIG_DIR = tempDir;
    const requestId = randomUUID();
    const controlInput = `${JSON.stringify({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'get_usage', skip_behaviors: true },
    })}\n`;
    const result = await runProbeCommand(
      options.runner,
      command,
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--tools',
        '',
      ],
      env,
      { input: controlInput, timeoutMs: USAGE_TIMEOUT_MS, signal: options.signal },
    );
    const windows: CliUsageWindow[] = [];
    for (const line of result.stdout.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as {
          type?: unknown;
          response?: { request_id?: unknown; response?: Record<string, unknown> };
        };
        if (event.type !== 'control_response' || event.response?.request_id !== requestId) continue;
        const body = event.response?.response ?? {};
        for (const [key, label, seconds] of [
          ['five_hour', '5-hour window', 5 * 3600],
          ['seven_day', '7-day window', 7 * 24 * 3600],
        ] as const) {
          const entry = body[key] as { utilization?: unknown; resets_at?: unknown } | undefined;
          if (!entry || typeof entry.utilization !== 'number') continue;
          windows.push({
            id: key,
            label,
            usedPercent: Math.min(100, Math.max(0, Math.round(entry.utilization))),
            resetAt: typeof entry.resets_at === 'string' ? entry.resets_at : null,
            limitWindowSeconds: seconds,
            subscriptionScope: 'account',
            subscriptionModel: null,
          });
        }
      } catch {
        continue;
      }
    }
    return {
      provider: 'claude-code',
      status: windows.length > 0 ? 'ready' : result.ok ? 'unavailable' : 'error',
      authMode: 'subscription',
      planLabel,
      accountBinding,
      windows,
      limitReached: windows.some((w) => w.usedPercent >= 100),
      subscriptionIncomplete: windows.length === 0,
      refreshedAt,
      error: windows.length > 0 ? null : result.stderr || 'Claude usage probe returned no windows.',
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export async function inspectCliUsage(
  provider: CliBridgeProvider,
  accountDomain: string,
  options: InspectOptions,
  customProber?: CustomUsageProber,
): Promise<CliUsageResponse> {
  if (customProber) return customProber(provider, accountDomain, options.signal);
  const refreshedAt = new Date().toISOString();

  if (provider === 'codex') return inspectCodexUsage(options, accountDomain, refreshedAt);
  if (provider === 'claude-code') return inspectClaudeUsage(options, accountDomain, refreshedAt);

  const command = executableFor('agy', options.commands);
  const env = scrubBridgeEnvironment(options.env, ['AGY_HOME', 'ANTIGRAVITY_HOME']);
  const [loginResult, usageResult] = await Promise.all([
    runProbeCommand(options.runner, command, ['login', '--status'], env, { signal: options.signal }),
    runProbeCommand(options.runner, command, ['usage', '--json'], env, {
      timeoutMs: USAGE_TIMEOUT_MS,
      signal: options.signal,
    }),
  ]);
  const identity = loginResult.ok ? parseAgyAccountIdentity(loginResult.stdout) : null;
  const accountBinding = identity
    ? computeAccountBinding(options.bindingSecret, 'agy', accountDomain, identity)
    : null;
  if (!usageResult.ok) {
    return {
      provider: 'agy',
      status: loginResult.ok ? 'error' : 'unavailable',
      authMode: loginResult.ok ? 'subscription' : 'unknown',
      planLabel: null,
      accountBinding,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: usageResult.stderr || 'Antigravity usage command failed.',
    };
  }
  try {
    const parsed = parseAgyUsageJson(usageResult.stdout);
    return {
      provider: 'agy',
      status: parsed.windows.length > 0 ? 'ready' : 'unavailable',
      authMode: 'subscription',
      planLabel: 'Antigravity',
      accountBinding,
      windows: parsed.windows,
      limitReached: parsed.limitReached,
      subscriptionIncomplete: parsed.windows.length === 0,
      refreshedAt,
      error: null,
    };
  } catch {
    return {
      provider: 'agy',
      status: 'error',
      authMode: 'subscription',
      planLabel: 'Antigravity',
      accountBinding,
      windows: [],
      limitReached: false,
      subscriptionIncomplete: true,
      refreshedAt,
      error: 'Antigravity usage response could not be parsed.',
    };
  }
}
