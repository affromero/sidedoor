import { readFileSync } from 'node:fs';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { TokenUsage } from '../../ai/index';
import {
  CLI_BRIDGE_ERROR_CODES,
  CliBridgeError,
  cliExecRequestSchema,
  cliExecStreamEventSchema,
  cliHealthResponseSchema,
  cliModelsResponseSchema,
  cliStatusResponseSchema,
  cliUsageResponseSchema,
  type CliBridgeErrorCode,
  type CliBridgeProvider,
  type CliExecRequest,
  type CliExecResult,
  type CliExecStreamEvent,
  type CliHealthResponse,
  type CliModelsResponse,
  type CliStatusResponse,
  type CliUsageResponse,
} from './protocol';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

export interface CliBridgeClientConfig {
  socketPath?: string;
  url?: string;
  token: string;
}

export function resolveCliBridgeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CliBridgeClientConfig | null {
  const socketPath = env.SIDEDOOR_CLI_BRIDGE_SOCKET?.trim() || undefined;
  const url = env.SIDEDOOR_CLI_BRIDGE_URL?.trim() || undefined;
  if (!socketPath && !url) return null;
  if (socketPath && url) {
    throw new CliBridgeError(
      'bad_request',
      'Configure only one of SIDEDOOR_CLI_BRIDGE_SOCKET or SIDEDOOR_CLI_BRIDGE_URL.',
    );
  }
  let token = env.SIDEDOOR_CLI_BRIDGE_TOKEN?.trim() || '';
  const tokenFile = env.SIDEDOOR_CLI_BRIDGE_TOKEN_FILE?.trim();
  if (!token && tokenFile) {
    try {
      token = readFileSync(tokenFile, 'utf8').trim();
    } catch (error) {
      throw new CliBridgeError(
        'unauthorized',
        `Unable to read SIDEDOOR_CLI_BRIDGE_TOKEN_FILE: ${tokenFile}`,
        {
          cause: error,
        },
      );
    }
  }
  if (!token) {
    throw new CliBridgeError(
      'unauthorized',
      'CLI bridge transport is configured without SIDEDOOR_CLI_BRIDGE_TOKEN or SIDEDOOR_CLI_BRIDGE_TOKEN_FILE.',
    );
  }
  return { ...(socketPath ? { socketPath } : { url }), token };
}

function isErrorCode(value: unknown): value is CliBridgeErrorCode {
  return typeof value === 'string' && (CLI_BRIDGE_ERROR_CODES as readonly string[]).includes(value);
}

function parseErrorPayload(statusCode: number, body: string): CliBridgeError {
  try {
    const parsed = JSON.parse(body) as { code?: unknown; error?: unknown };
    const code = isErrorCode(parsed.code)
      ? parsed.code
      : statusCode === 401
        ? 'unauthorized'
        : statusCode === 403
          ? 'forbidden'
          : statusCode === 429
            ? 'busy'
            : statusCode === 503
              ? 'unavailable'
              : 'bad_request';
    const message = typeof parsed.error === 'string' && parsed.error ? parsed.error : `HTTP ${statusCode}`;
    return new CliBridgeError(code, message, { statusCode });
  } catch {
    return new CliBridgeError(
      statusCode === 401 ? 'unauthorized' : statusCode === 403 ? 'forbidden' : 'unavailable',
      body.trim() || `CLI bridge returned HTTP ${statusCode}`,
      { statusCode },
    );
  }
}

export class CliBridgeClient {
  private readonly socketPath: string | null;
  private readonly baseUrl: URL | null;
  private readonly token: string;

  constructor(config: CliBridgeClientConfig) {
    if (!config.socketPath && !config.url) {
      throw new CliBridgeError('bad_request', 'CLI bridge client requires either socketPath or url.');
    }
    if (config.socketPath && config.url) {
      throw new CliBridgeError('bad_request', 'CLI bridge client accepts socketPath or url, not both.');
    }
    if (!config.token || config.token.length < 16) {
      throw new CliBridgeError('unauthorized', 'CLI bridge client requires a valid bearer token.');
    }
    this.socketPath = config.socketPath ?? null;
    this.baseUrl = config.url ? new URL(config.url) : null;
    if (this.baseUrl && this.baseUrl.protocol !== 'http:' && this.baseUrl.protocol !== 'https:') {
      throw new CliBridgeError('bad_request', 'CLI bridge URL must use http:// or https://.');
    }
    this.token = config.token;
  }

  private openRequest(
    method: 'GET' | 'POST',
    pathname: string,
    payload: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ req: ClientRequest; res: IncomingMessage }> {
    signal?.throwIfAborted();
    const headers: Record<string, string | number> = {
      accept: pathname === '/v1/exec' ? 'application/x-ndjson' : 'application/json',
    };
    if (pathname !== '/v1/health') {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = Buffer.byteLength(payload, 'utf8');
    }

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const done = (error: unknown, value?: { req: ClientRequest; res: IncomingMessage }) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (error) rejectPromise(error);
        else resolvePromise(value!);
      };

      const targetPath = this.baseUrl ? `${this.baseUrl.pathname.replace(/\/$/, '')}${pathname}` : pathname;
      const req =
        this.baseUrl?.protocol === 'https:'
          ? httpsRequest(
              {
                hostname: this.baseUrl.hostname,
                port: this.baseUrl.port || 443,
                path: targetPath,
                method,
                headers,
              },
              (res) => done(null, { req, res }),
            )
          : httpRequest(
              this.socketPath
                ? { socketPath: this.socketPath, path: pathname, method, headers }
                : {
                    hostname: this.baseUrl!.hostname,
                    port: this.baseUrl!.port || 80,
                    path: targetPath,
                    method,
                    headers,
                  },
              (res) => done(null, { req, res }),
            );

      const onAbort = () => {
        req.destroy(new CliBridgeError('aborted', 'CLI bridge request aborted', { cause: signal?.reason }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.once('error', (error) => {
        if (error instanceof CliBridgeError) {
          done(error);
          return;
        }
        done(
          new CliBridgeError(
            signal?.aborted ? 'aborted' : 'unavailable',
            `CLI bridge transport failed: ${error.message}`,
            { cause: error },
          ),
        );
      });

      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    pathname: string,
    body: unknown,
    parse: (value: unknown) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const { req, res } = await this.openRequest(method, pathname, payload, signal);
    const onAbort = () => {
      req.destroy(new CliBridgeError('aborted', 'CLI bridge request aborted', { cause: signal?.reason }));
      res.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of res) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          throw new CliBridgeError('output_limit', 'CLI bridge response exceeds allowed byte limit.');
        }
        chunks.push(buffer);
      }
      const text = Buffer.concat(chunks, total).toString('utf8');
      const statusCode = res.statusCode ?? 500;
      if (statusCode < 200 || statusCode >= 300) {
        throw parseErrorPayload(statusCode, text);
      }
      let json: unknown;
      try {
        json = JSON.parse(text) as unknown;
      } catch (error) {
        throw new CliBridgeError('protocol_error', 'CLI bridge returned malformed JSON.', { cause: error });
      }
      return parse(json);
    } catch (error) {
      if (error instanceof CliBridgeError) throw error;
      throw new CliBridgeError(
        signal?.aborted ? 'aborted' : 'unavailable',
        signal?.aborted
          ? 'CLI bridge request aborted'
          : `CLI bridge transport failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  health(signal?: AbortSignal): Promise<CliHealthResponse> {
    return this.requestJson('GET', '/v1/health', undefined, (v) => cliHealthResponseSchema.parse(v), signal);
  }

  status(provider: CliBridgeProvider, signal?: AbortSignal): Promise<CliStatusResponse> {
    return this.requestJson(
      'POST',
      '/v1/status',
      { provider },
      (v) => cliStatusResponseSchema.parse(v),
      signal,
    );
  }

  models(provider: CliBridgeProvider, signal?: AbortSignal): Promise<CliModelsResponse> {
    return this.requestJson(
      'POST',
      '/v1/models',
      { provider },
      (v) => cliModelsResponseSchema.parse(v),
      signal,
    );
  }

  usage(
    provider: CliBridgeProvider,
    options?: { accountDomain?: string; signal?: AbortSignal },
  ): Promise<CliUsageResponse> {
    return this.requestJson(
      'POST',
      '/v1/usage',
      {
        provider,
        ...(options?.accountDomain ? { accountDomain: options.accountDomain } : {}),
      },
      (v) => cliUsageResponseSchema.parse(v),
      options?.signal,
    );
  }

  async *streamExec(request: CliExecRequest, signal?: AbortSignal): AsyncGenerator<CliExecStreamEvent> {
    const validated = cliExecRequestSchema.parse(request);
    const { req, res } = await this.openRequest('POST', '/v1/exec', JSON.stringify(validated), signal);
    const onAbort = () => {
      req.destroy(new CliBridgeError('aborted', 'CLI bridge stream aborted', { cause: signal?.reason }));
      res.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const statusCode = res.statusCode ?? 500;
      if (statusCode < 200 || statusCode >= 300) {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of res) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.byteLength;
          if (total > 256 * 1024) break;
          chunks.push(buffer);
        }
        throw parseErrorPayload(statusCode, Buffer.concat(chunks, total).toString('utf8'));
      }

      let buffer = '';
      let sawDone = false;
      const decoder = new TextDecoder('utf-8', { fatal: false });

      const parseLine = (line: string): CliExecStreamEvent | null => {
        if (!line.trim()) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch (error) {
          throw new CliBridgeError('protocol_error', 'Malformed NDJSON frame from CLI bridge.', {
            cause: error,
          });
        }
        try {
          return cliExecStreamEventSchema.parse(parsed);
        } catch (error) {
          throw new CliBridgeError('protocol_error', 'Invalid event frame from CLI bridge.', {
            cause: error,
          });
        }
      };

      for await (const chunk of res) {
        const text = decoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), { stream: true });
        buffer += text;
        if (buffer.length > MAX_LINE_BYTES) {
          throw new CliBridgeError('output_limit', 'CLI bridge stream line exceeds allowed size.');
        }
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const event = parseLine(line);
          if (event) {
            if (sawDone) {
              throw new CliBridgeError('protocol_error', 'CLI bridge sent output after terminal done frame.');
            }
            if (event.type === 'done') sawDone = true;
            yield event;
          }
          newline = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const event = parseLine(buffer);
        if (event) {
          if (sawDone) {
            throw new CliBridgeError('protocol_error', 'CLI bridge sent output after terminal done frame.');
          }
          if (event.type === 'done') sawDone = true;
          yield event;
        }
      }
      if (!sawDone) {
        throw new CliBridgeError(
          signal?.aborted ? 'aborted' : 'protocol_error',
          'CLI bridge stream closed without a terminal done frame.',
        );
      }
    } catch (error) {
      if (error instanceof CliBridgeError) throw error;
      throw new CliBridgeError(
        signal?.aborted ? 'aborted' : 'unavailable',
        signal?.aborted
          ? 'CLI bridge stream aborted'
          : `CLI bridge stream failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (!res.destroyed) res.destroy();
      if (!req.destroyed) req.destroy();
    }
  }

  async exec(
    request: CliExecRequest,
    options?: {
      signal?: AbortSignal;
      onText?: (delta: string) => void;
      onUsage?: (usage: TokenUsage) => void;
    },
  ): Promise<CliExecResult> {
    let streamed = '';
    let usage: TokenUsage = { inputTokens: null, outputTokens: null };
    let finalText: string | null = null;
    let model: string | null = request.model ?? null;

    for await (const event of this.streamExec(request, options?.signal)) {
      if (event.type === 'ping') continue;
      if (event.type === 'text') {
        streamed += event.text;
        options?.onText?.(event.text);
      } else if (event.type === 'usage') {
        usage = { ...event.usage };
        options?.onUsage?.(usage);
      } else if (event.type === 'done') {
        if (event.usage) {
          usage = { ...event.usage };
          options?.onUsage?.(usage);
        }
        if (!event.ok) {
          throw new CliBridgeError(
            event.code ?? 'exit_failed',
            event.error ?? `${request.provider}: CLI bridge execution failed.`,
            { exitCode: event.exitCode },
          );
        }
        finalText = event.finalText;
        model = event.model;
      }
    }

    return {
      content: finalText ?? streamed,
      model,
      usage,
    };
  }
}
