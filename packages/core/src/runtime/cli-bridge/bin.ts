import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadOrCreateBridgeSecret } from './credentials';
import { CLI_BRIDGE_PROVIDERS, type CliBridgeProvider } from './protocol';
import { startCliBridgeServer, type CliBridgeListenTarget } from './server';

export interface ParsedCliBridgeArgs {
  help: boolean;
  socketPath?: string;
  host?: string;
  port?: number;
  allowNonLoopback: boolean;
  socketMode?: number;
  tokenFile: string;
  stateDir: string;
  providers: CliBridgeProvider[];
  allowWebSearch: boolean;
}

const HELP_TEXT = `Usage: sidedoor-cli-bridge [options]

Run the Sidedoor host CLI bridge for claude-code, codex, and agy.

Options:
  --socket <path>         Listen on a Unix domain socket (recommended on Linux)
  --socket-mode <octal>   Unix socket file mode (default: 0600)
  --host <address>        Loopback TCP host (default: 127.0.0.1 when --socket is omitted)
  --port <number>         Loopback TCP port (default: 4319)
  --allow-non-loopback    Explicitly allow binding a non-loopback address (e.g. Docker bridge IP)
  --token-file <path>     Path to 0600 bearer token file (created if missing)
  --state-dir <path>      Directory for persistent bridge state (default: ~/.sidedoor/cli-bridge)
  --providers <list>      Comma-separated allowlist (claude-code,codex,agy)
  --allow-web-search      Permit host web search when callers request useWebSearch
  -h, --help              Show this help message
`;

export function parseCliBridgeArgs(argv: readonly string[]): ParsedCliBridgeArgs {
  const stateDirDefault = join(homedir(), '.sidedoor', 'cli-bridge');
  let help = false;
  let socketPath: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let allowNonLoopback = false;
  let socketMode: number | undefined;
  let tokenFile: string | undefined;
  let stateDir = stateDirDefault;
  let providers: CliBridgeProvider[] = [...CLI_BRIDGE_PROVIDERS];
  let allowWebSearch = false;

  const takeValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (!value || value.startsWith('-')) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--socket') {
      socketPath = resolve(takeValue(index, arg));
      index += 1;
    } else if (arg === '--socket-mode') {
      const raw = takeValue(index, arg);
      if (!/^0?[0-7]{3}$/.test(raw)) throw new Error(`Invalid octal --socket-mode: ${raw}`);
      socketMode = parseInt(raw, 8);
      index += 1;
    } else if (arg === '--host') {
      host = takeValue(index, arg);
      index += 1;
    } else if (arg === '--port') {
      const raw = Number(takeValue(index, arg));
      if (!Number.isInteger(raw) || raw < 0 || raw > 65535) {
        throw new Error(`Invalid --port: ${argv[index + 1]}`);
      }
      port = raw;
      index += 1;
    } else if (arg === '--allow-non-loopback') {
      allowNonLoopback = true;
    } else if (arg === '--token-file') {
      tokenFile = resolve(takeValue(index, arg));
      index += 1;
    } else if (arg === '--state-dir') {
      stateDir = resolve(takeValue(index, arg));
      index += 1;
    } else if (arg === '--providers') {
      const raw = takeValue(index, arg);
      const list = raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const valid = new Set<string>(CLI_BRIDGE_PROVIDERS);
      if (list.length === 0 || list.some((item) => !valid.has(item))) {
        throw new Error(`Invalid --providers list: ${raw}`);
      }
      providers = list as CliBridgeProvider[];
      index += 1;
    } else if (arg === '--allow-web-search') {
      allowWebSearch = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (socketPath && (host !== undefined || port !== undefined)) {
    throw new Error('Specify either --socket or --host/--port, not both.');
  }

  return {
    help,
    socketPath,
    host: socketPath ? undefined : (host ?? '127.0.0.1'),
    port: socketPath ? undefined : (port ?? 4319),
    allowNonLoopback,
    socketMode,
    tokenFile: tokenFile ?? join(stateDir, 'token'),
    stateDir,
    providers,
    allowWebSearch,
  };
}

export async function runCliBridgeCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliBridgeArgs(argv);
  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const token = loadOrCreateBridgeSecret(parsed.tokenFile).toString('utf8');
  const bindingSecret = loadOrCreateBridgeSecret(join(parsed.stateDir, 'binding-secret'));
  const listen: CliBridgeListenTarget = parsed.socketPath
    ? {
        socketPath: parsed.socketPath,
        ...(parsed.socketMode !== undefined ? { socketMode: parsed.socketMode } : {}),
      }
    : {
        host: parsed.host!,
        port: parsed.port!,
        allowNonLoopback: parsed.allowNonLoopback,
      };

  const server = await startCliBridgeServer({
    listen,
    token,
    bindingSecret,
    allowedProviders: parsed.providers,
    allowWebSearch: parsed.allowWebSearch,
  });

  process.stdout.write(
    `sidedoor-cli-bridge listening on ${server.endpoint} (providers: ${parsed.providers.join(', ')}, webSearch: ${parsed.allowWebSearch ? 'enabled' : 'disabled'}, tokenFile: ${parsed.tokenFile})\n`,
  );

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}
