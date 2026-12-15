import { timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { z } from 'zod';
import { LocalCliExecutor, type LocalCliExecutorOptions } from './executor';
import {
  CLI_BRIDGE_PROTOCOL_VERSION,
  CliBridgeError,
  cliExecRequestSchema,
  cliModelsRequestSchema,
  cliStatusRequestSchema,
  cliUsageRequestSchema,
  isCliBridgeCleanupError,
  type CliBridgeErrorCode,
  type CliExecStreamEvent,
} from './protocol';

const STATIC_ERROR_MESSAGES: Record<CliBridgeErrorCode, string> = {
  unauthorized: 'Invalid or missing bridge token.',
  forbidden: 'Request forbidden by CLI bridge policy.',
  bad_request: 'Invalid CLI bridge request.',
  busy: 'CLI bridge concurrency limit reached.',
  unavailable: 'Requested CLI is unavailable on the host.',
  start_failed: 'Failed to start CLI executable on the host.',
  exit_failed: 'CLI execution failed on the host.',
  output_limit: 'CLI output exceeded the allowed byte limit.',
  protocol_error: 'CLI output violated the expected protocol.',
  cleanup_failed: 'Host CLI cleanup failed.',
  timeout: 'CLI execution timed out.',
  aborted: 'CLI execution aborted.',
};

const CONTROL_BODY_LIMIT = 64 * 1024;
const EXEC_BODY_LIMIT = 32 * 1024 * 1024;
const DEFAULT_KEEPALIVE_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export type CliBridgeListenTarget =
  { socketPath: string; socketMode?: number } | { host: string; port: number; allowNonLoopback?: boolean };

export interface CliBridgeServerOptions extends LocalCliExecutorOptions {
  listen: CliBridgeListenTarget;
  /** Shared bearer secret (at least 16 characters). */
  token: string;
  /** Optional custom executor (defaults to LocalCliExecutor). */
  executor?: LocalCliExecutor;
  keepaliveIntervalMs?: number;
}

export interface CliBridgeServer {
  readonly endpoint: string;
  readonly socketPath: string | null;
  readonly port: number | null;
  close(): Promise<void>;
}

function bearerAuthorized(header: string | undefined, expected: Buffer): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice('Bearer '.length), 'utf8');
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

async function readIncomingJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new CliBridgeError('bad_request', `Request body exceeds ${maxBytes} bytes.`, { statusCode: 413 });
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CliBridgeError('bad_request', 'Malformed JSON request body.', { statusCode: 400 });
  }
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  if (response.headersSent) return;
  const serialized = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(serialized),
    'cache-control': 'no-store',
  });
  response.end(serialized);
}

function httpStatusForError(error: unknown): number {
  if (error instanceof CliBridgeError) {
    if (error.statusCode) return error.statusCode;
    switch (error.code) {
      case 'unauthorized':
        return 401;
      case 'forbidden':
        return 403;
      case 'bad_request':
        return 400;
      case 'busy':
        return 429;
      case 'unavailable':
      case 'start_failed':
        return 503;
      default:
        return 500;
    }
  }
  if (error instanceof z.ZodError) return 400;
  return 500;
}

function writeNdjson(response: ServerResponse, event: CliExecStreamEvent): void {
  if (response.writableEnded || response.destroyed) return;
  response.write(`${JSON.stringify(event)}\n`);
}

async function prepareUnixSocket(socketPath: string): Promise<void> {
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) {
      throw new Error(`Refusing to overwrite non-socket file at ${socketPath}`);
    }
    await unlink(socketPath);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

export async function startCliBridgeServer(options: CliBridgeServerOptions): Promise<CliBridgeServer> {
  if (!options.token || options.token.length < 16) {
    throw new Error('CLI bridge bearer token must be at least 16 characters.');
  }
  if (!('socketPath' in options.listen)) {
    const host = options.listen.host.trim();
    if (!LOOPBACK_HOSTS.has(host) && !options.listen.allowNonLoopback) {
      throw new Error(
        `Refusing to bind CLI bridge to non-loopback address "${host}" without allowNonLoopback: true.`,
      );
    }
  }

  const expectedToken = Buffer.from(options.token, 'utf8');
  const executor = options.executor ?? new LocalCliExecutor(options);
  const keepaliveMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
  const activeControllers = new Set<AbortController>();

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const method = request.method ?? 'GET';
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;

    if (method === 'GET' && pathname === '/v1/health') {
      sendJson(response, 200, { ok: true, protocolVersion: CLI_BRIDGE_PROTOCOL_VERSION });
      return;
    }

    if (!bearerAuthorized(request.headers.authorization, expectedToken)) {
      sendJson(response, 401, { code: 'unauthorized', error: 'Invalid or missing bridge token.' });
      return;
    }

    if (method !== 'POST') {
      sendJson(response, 405, { code: 'bad_request', error: 'Method not allowed.' });
      return;
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const onClose = () => {
      if (!response.writableEnded) controller.abort(new Error('Bridge client disconnected'));
    };
    response.on('close', onClose);

    try {
      if (pathname === '/v1/status') {
        const body = cliStatusRequestSchema.parse(await readIncomingJson(request, CONTROL_BODY_LIMIT));
        const result = await executor.status(body.provider, controller.signal);
        sendJson(response, 200, result);
        return;
      }

      if (pathname === '/v1/models') {
        const body = cliModelsRequestSchema.parse(await readIncomingJson(request, CONTROL_BODY_LIMIT));
        const result = await executor.models(body.provider, controller.signal);
        sendJson(response, 200, result);
        return;
      }

      if (pathname === '/v1/usage') {
        const body = cliUsageRequestSchema.parse(await readIncomingJson(request, CONTROL_BODY_LIMIT));
        const result = await executor.usage(
          body.provider,
          body.accountDomain ?? 'default',
          controller.signal,
        );
        sendJson(response, 200, result);
        return;
      }

      if (pathname === '/v1/exec') {
        const body = cliExecRequestSchema.parse(await readIncomingJson(request, EXEC_BODY_LIMIT));
        if (body.useWebSearch && !options.allowWebSearch) {
          sendJson(response, 403, {
            code: 'forbidden',
            error: 'Host web search is disabled by CLI bridge policy.',
          });
          return;
        }
        if (options.allowedProviders && !options.allowedProviders.includes(body.provider)) {
          sendJson(response, 403, {
            code: 'forbidden',
            error: `Provider "${body.provider}" is not enabled on this CLI bridge.`,
          });
          return;
        }

        response.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        response.flushHeaders();

        let emittedDone = false;
        let keepalive: ReturnType<typeof setInterval> | null =
          keepaliveMs > 0
            ? setInterval(() => {
                if (!emittedDone) writeNdjson(response, { type: 'ping' });
              }, keepaliveMs)
            : null;
        keepalive?.unref?.();
        const stopKeepalive = () => {
          if (keepalive) {
            clearInterval(keepalive);
            keepalive = null;
          }
        };

        try {
          for await (const event of executor.exec(body, controller.signal)) {
            if (event.type === 'done') {
              emittedDone = true;
              stopKeepalive();
            }
            writeNdjson(response, event);
          }
          if (!emittedDone) {
            emittedDone = true;
            stopKeepalive();
            writeNdjson(response, {
              type: 'done',
              ok: false,
              finalText: null,
              model: body.model ?? null,
              exitCode: null,
              code: 'protocol_error',
              error: 'CLI execution finished without a terminal record.',
            });
          }
        } catch (error) {
          stopKeepalive();
          if (!emittedDone) {
            emittedDone = true;
            const cleanupFailed = isCliBridgeCleanupError(error);
            const bridgeError = error instanceof CliBridgeError ? error : null;
            const errorCode: CliBridgeErrorCode = cleanupFailed
              ? 'cleanup_failed'
              : (bridgeError?.code ?? 'exit_failed');
            writeNdjson(response, {
              type: 'done',
              ok: false,
              finalText: null,
              model: body.model ?? null,
              exitCode: bridgeError?.exitCode ?? null,
              code: errorCode,
              error: STATIC_ERROR_MESSAGES[errorCode],
            });
          }
        } finally {
          stopKeepalive();
          if (!response.writableEnded) response.end();
        }
        return;
      }

      sendJson(response, 404, { code: 'bad_request', error: 'Unknown CLI bridge route.' });
    } catch (error) {
      const status = httpStatusForError(error);
      const code: CliBridgeErrorCode =
        error instanceof CliBridgeError
          ? error.code
          : error instanceof z.ZodError
            ? 'bad_request'
            : 'exit_failed';
      sendJson(response, status, {
        code,
        error: STATIC_ERROR_MESSAGES[code],
      });
    } finally {
      response.off('close', onClose);
      activeControllers.delete(controller);
    }
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  // Long-running CLI turns routinely exceed Node's 300s default requestTimeout.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 30_000;

  let socketPath: string | null = null;
  let port: number | null = null;
  let endpoint: string;

  if ('socketPath' in options.listen) {
    socketPath = options.listen.socketPath;
    await prepareUnixSocket(socketPath);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(socketPath!, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
    await chmod(socketPath, options.listen.socketMode ?? 0o600);
    endpoint = `unix://${socketPath}`;
  } else {
    const tcpListen = options.listen;
    const host = tcpListen.host.trim();
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(tcpListen.port, host, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
    const address = server.address() as AddressInfo;
    port = address.port;
    const formattedHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    endpoint = `http://${formattedHost}:${port}`;
  }

  let closed = false;
  return {
    endpoint,
    socketPath,
    port,
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of activeControllers) {
        controller.abort(new Error('CLI bridge server shutting down'));
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
      });
      if (socketPath) {
        await unlink(socketPath).catch(() => undefined);
      }
    },
  };
}
