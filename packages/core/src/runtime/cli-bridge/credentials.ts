import { createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { agentEnvironment } from '../process/environment';
import { CliBridgeError, type CliAuthMode, type CliBridgeProvider } from './protocol';

export interface ClaudeConfigLease {
  env: Record<string, string>;
  release(): void;
}

const BRIDGE_SECRET_ENV_PREFIX = 'SIDEDOOR_CLI_BRIDGE_';
let claudeCredentialMutex: Promise<void> = Promise.resolve();

export function scrubBridgeEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  allowKeys: readonly string[],
  stripKeys: readonly string[] = [],
): Record<string, string> {
  const env = agentEnvironment(source, allowKeys);
  for (const key of Object.keys(env)) {
    if (key.startsWith(BRIDGE_SECRET_ENV_PREFIX)) delete env[key];
  }
  for (const key of stripKeys) delete env[key];
  return env;
}

function credentialGeneration(provider: 'claude-code' | 'codex', contents: string): number {
  try {
    const parsed = JSON.parse(contents) as {
      claudeAiOauth?: { refreshTokenExpiresAt?: unknown };
      last_refresh?: unknown;
    };
    if (provider === 'claude-code') {
      const expiry = parsed?.claudeAiOauth?.refreshTokenExpiresAt;
      return typeof expiry === 'number' ? expiry : -1;
    }
    const refreshed = typeof parsed?.last_refresh === 'string' ? Date.parse(parsed.last_refresh) : NaN;
    return Number.isNaN(refreshed) ? -1 : refreshed;
  } catch {
    return -1;
  }
}

export function supersedesCliCredentials(
  provider: 'claude-code' | 'codex',
  pathname: string,
  candidate: string,
): boolean {
  let existing: string;
  try {
    existing = readFileSync(pathname, 'utf8');
  } catch {
    return true;
  }
  const current = credentialGeneration(provider, existing);
  if (current < 0) return true;
  return credentialGeneration(provider, candidate) > current;
}

export function resolveClaudeCredentialsPath(env: Readonly<Record<string, string | undefined>>): string {
  const base = env.CLAUDE_CONFIG_DIR?.trim() || env.CLAUDE_HOME?.trim() || join(homedir(), '.claude');
  return join(resolve(base), '.credentials.json');
}

export function resolveCodexHome(env: Readonly<Record<string, string | undefined>>): string {
  return resolve(env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
}

async function withClaudeMutex<T>(fn: () => T): Promise<T> {
  let release!: () => void;
  const previous = claudeCredentialMutex;
  claudeCredentialMutex = new Promise<void>((resolveMutex) => {
    release = resolveMutex;
  });
  await previous;
  try {
    return fn();
  } finally {
    release();
  }
}

/**
 * Give every Claude Code invocation its own 0o700 CLAUDE_CONFIG_DIR seeded from
 * the host's .credentials.json, serializing reads and atomic OAuth refresh
 * writebacks so concurrent turns cannot corrupt .claude.json or retire each
 * other's refresh tokens.
 */
export async function acquireClaudeConfigLease(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  baseEnv: Record<string, string>,
): Promise<ClaudeConfigLease> {
  const sharedPath = resolveClaudeCredentialsPath(sourceEnv);
  const env = { ...baseEnv };
  const seeded = await withClaudeMutex(() => {
    if (!existsSync(sharedPath)) return null;
    try {
      const dir = mkdtempSync(join(tmpdir(), 'sidedoor-claude-cfg-'));
      chmodSync(dir, 0o700);
      const target = join(dir, '.credentials.json');
      copyFileSync(sharedPath, target);
      chmodSync(target, 0o600);
      const raw = readFileSync(target, 'utf8');
      return { dir, raw };
    } catch {
      return null;
    }
  });

  if (!seeded) return { env, release: () => {} };

  env.CLAUDE_CONFIG_DIR = seeded.dir;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;

  const release = () => {
    const failures: unknown[] = [];
    let tempDir: string | undefined;
    let tempFile: string | undefined;
    try {
      const currentPath = join(seeded.dir, '.credentials.json');
      if (existsSync(currentPath)) {
        const current = readFileSync(currentPath, 'utf8');
        if (current !== seeded.raw && supersedesCliCredentials('claude-code', sharedPath, current)) {
          tempDir = mkdtempSync(join(dirname(sharedPath), '.claude-refresh-'));
          tempFile = join(tempDir, '.credentials.json');
          writeFileSync(tempFile, current, { mode: 0o600 });
          renameSync(tempFile, sharedPath);
          tempFile = undefined;
        }
      }
    } catch (error) {
      failures.push(error);
    }
    for (const target of [tempFile, tempDir, seeded.dir]) {
      if (!target) continue;
      try {
        rmSync(target, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new CliBridgeError('cleanup_failed', 'Claude configuration cleanup or refresh writeback failed', {
        cause: new AggregateError(failures, 'Claude config cleanup failed'),
      });
    }
  };

  return { env, release };
}

export function loadOrCreateBridgeSecret(pathname: string): Buffer {
  const resolved = resolve(pathname);
  if (existsSync(resolved)) {
    const raw = readFileSync(resolved, 'utf8').trim();
    if (raw.length >= 32) return Buffer.from(raw, 'utf8');
  }
  mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 });
  const generated = randomBytes(32).toString('hex');
  writeFileSync(resolved, `${generated}\n`, { mode: 0o600 });
  chmodSync(resolved, 0o600);
  return Buffer.from(generated, 'utf8');
}

export function computeAccountBinding(
  secret: Buffer,
  provider: CliBridgeProvider,
  domain: string,
  stableIdentity: string,
): string {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['sidedoor-cli-bridge-account-v1', provider, domain, stableIdentity]))
    .digest('hex');
}

export function readCodexAuthInfo(env: Readonly<Record<string, string | undefined>>): {
  authMode: CliAuthMode;
  accountId: string | null;
  accessToken: string | null;
  codexHome: string;
} {
  const codexHome = resolveCodexHome(env);
  if (env.CODEX_API_KEY?.trim()) {
    return { authMode: 'api_key', accountId: null, accessToken: null, codexHome };
  }
  const authPath = join(codexHome, 'auth.json');
  if (!existsSync(authPath)) {
    return { authMode: 'unknown', accountId: null, accessToken: null, codexHome };
  }
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as {
      auth_mode?: unknown;
      OPENAI_API_KEY?: unknown;
      tokens?: { access_token?: unknown; account_id?: unknown };
    };
    const apiKey = typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim().length > 0;
    const authMode: CliAuthMode =
      apiKey || parsed.auth_mode === 'apikey'
        ? 'api_key'
        : parsed.auth_mode === 'chatgpt'
          ? 'subscription'
          : 'unknown';
    const accessToken =
      typeof parsed.tokens?.access_token === 'string' && parsed.tokens.access_token.trim()
        ? parsed.tokens.access_token.trim()
        : null;
    const accountId =
      typeof parsed.tokens?.account_id === 'string' &&
      parsed.tokens.account_id.trim() &&
      parsed.tokens.account_id.trim().toLowerCase() !== 'unknown'
        ? parsed.tokens.account_id.trim()
        : null;
    return { authMode, accountId, accessToken, codexHome };
  } catch {
    return { authMode: 'unknown', accountId: null, accessToken: null, codexHome };
  }
}

export function parseAgyAccountIdentity(loginStatusOutput: string): string | null {
  const match = /Signed in as ([^\s(]+)/i.exec(loginStatusOutput);
  return match?.[1]?.trim().toLowerCase() ?? null;
}
