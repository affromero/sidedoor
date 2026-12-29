import { constants as fsConstants } from 'node:fs';
import { chmod, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { TokenUsage } from '../../ai/index';
import {
  AgyOutputDecoder,
  ClaudeOutputDecoder,
  CliProtocolError,
  CodexOutputDecoder,
  type CliOutputEvent,
} from '../process/cli';
import { ProcessExecutionError, ProcessRunner } from '../process/process';
import {
  acquireClaudeConfigLease,
  createCodexRequestHome,
  scrubBridgeEnvironment,
  type ClaudeConfigLease,
} from './credentials';
import {
  inspectCliModels,
  inspectCliStatus,
  inspectCliUsage,
  type CliCommandMap,
  type CustomUsageProber,
} from './host-inspect';
import {
  buildCliInvocationSpec,
  decodeCliAttachments,
  parseCodexVersion,
  type CliInvocationPaths,
} from './invocation';
import {
  CliBridgeError,
  cliExecRequestSchema,
  type CliBridgeProvider,
  type CliExecRequest,
  type CliExecStreamEvent,
  type CliModelsResponse,
  type CliStatusResponse,
  type CliUsageResponse,
} from './protocol';

const DEFAULT_EXEC_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const AGY_CONVERSATION_ID_PATTERN = /"conversation_id"\s*:\s*"([a-zA-Z0-9_-]{8,128})"/;

export interface LocalCliExecutorOptions {
  env?: Readonly<Record<string, string | undefined>>;
  controlConcurrency?: number;
  execConcurrency?: number;
  bindingSecret?: Buffer;
  commands?: CliCommandMap;
  usageProbers?: Partial<Record<CliBridgeProvider, CustomUsageProber>>;
  fetch?: typeof globalThis.fetch;
  /** Default false: reject requests with useWebSearch: true unless explicitly enabled. */
  allowWebSearch?: boolean;
  /** Optional provider allowlist. Defaults to all supported CLI providers. */
  allowedProviders?: readonly CliBridgeProvider[];
}

async function readBoundedFile(pathname: string, maxBytes: number): Promise<string> {
  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await open(pathname, flags);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new CliBridgeError('protocol_error', 'Codex final answer path is not a regular file.');
    }
    if (metadata.size > maxBytes) {
      throw new CliBridgeError('output_limit', 'Codex final answer exceeds the allowed output byte limit.');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const slice = Buffer.alloc(Math.min(64 * 1024, maxBytes - total + 1));
      const { bytesRead } = await handle.read(slice, 0, slice.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new CliBridgeError('output_limit', 'Codex final answer exceeds the allowed output byte limit.');
      }
      chunks.push(slice.subarray(0, bytesRead));
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
  } finally {
    await handle.close();
  }
}

function emptyUsage(): TokenUsage {
  return { inputTokens: null, outputTokens: null };
}

export class LocalCliExecutor {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly controlRunner: ProcessRunner;
  private readonly execRunner: ProcessRunner;
  private readonly bindingSecret: Buffer;
  private readonly commands: CliCommandMap | undefined;
  private readonly usageProbers: Partial<Record<CliBridgeProvider, CustomUsageProber>> | undefined;
  private readonly fetchImpl: typeof globalThis.fetch | undefined;
  private readonly allowWebSearch: boolean;
  private readonly allowedProviders: ReadonlySet<CliBridgeProvider>;

  constructor(options: LocalCliExecutorOptions = {}) {
    this.env = options.env ?? process.env;
    this.controlRunner = new ProcessRunner(options.controlConcurrency ?? 4);
    this.execRunner = new ProcessRunner(options.execConcurrency ?? 4);
    this.bindingSecret = options.bindingSecret ?? randomBytes(32);
    this.commands = options.commands;
    this.usageProbers = options.usageProbers;
    this.fetchImpl = options.fetch;
    this.allowWebSearch = options.allowWebSearch ?? false;
    this.allowedProviders = new Set(options.allowedProviders ?? ['claude-code', 'codex', 'agy']);
  }

  private assertProviderAllowed(provider: CliBridgeProvider): void {
    if (!this.allowedProviders.has(provider)) {
      throw new CliBridgeError('forbidden', `Provider "${provider}" is not enabled on this CLI bridge.`, {
        statusCode: 403,
      });
    }
  }

  status(provider: CliBridgeProvider, signal?: AbortSignal): Promise<CliStatusResponse> {
    this.assertProviderAllowed(provider);
    return inspectCliStatus(provider, {
      env: this.env,
      runner: this.controlRunner,
      commands: this.commands,
      bindingSecret: this.bindingSecret,
      fetch: this.fetchImpl,
      signal,
    });
  }

  models(provider: CliBridgeProvider, signal?: AbortSignal): Promise<CliModelsResponse> {
    this.assertProviderAllowed(provider);
    return inspectCliModels(provider, {
      env: this.env,
      runner: this.controlRunner,
      commands: this.commands,
      bindingSecret: this.bindingSecret,
      fetch: this.fetchImpl,
      signal,
    });
  }

  usage(
    provider: CliBridgeProvider,
    accountDomain = 'default',
    signal?: AbortSignal,
  ): Promise<CliUsageResponse> {
    this.assertProviderAllowed(provider);
    return inspectCliUsage(
      provider,
      accountDomain,
      {
        env: this.env,
        runner: this.controlRunner,
        commands: this.commands,
        bindingSecret: this.bindingSecret,
        fetch: this.fetchImpl,
        signal,
      },
      this.usageProbers?.[provider],
    );
  }

  async *exec(rawRequest: CliExecRequest, signal?: AbortSignal): AsyncGenerator<CliExecStreamEvent> {
    const request = cliExecRequestSchema.parse(rawRequest);
    this.assertProviderAllowed(request.provider);
    if (request.useWebSearch && !this.allowWebSearch) {
      throw new CliBridgeError('forbidden', 'Host web search is disabled by CLI bridge policy.', {
        statusCode: 403,
      });
    }
    signal?.throwIfAborted();

    const attachments = decodeCliAttachments(request.attachments);
    const hasDocumentPages = attachments.some((item) => item.documentPage !== undefined);
    const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const timeoutMs = request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

    let codexDocumentVersion: string | undefined;
    let codexDocumentProviderId: string | undefined;
    if (request.provider === 'codex' && hasDocumentPages) {
      const status = await this.status('codex', signal);
      signal?.throwIfAborted();
      const parsed = status.version ? parseCodexVersion(status.version) : null;
      if (!parsed || !parsed.supportsDocumentHttp) {
        throw new CliBridgeError(
          'unavailable',
          `Original PDF input requires Codex CLI >= 0.160.0 (found: ${status.version ?? 'unavailable'}).`,
        );
      }
      codexDocumentVersion = parsed.version;
      codexDocumentProviderId = `sidedoor-document-http-${randomUUID()}`;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'sidedoor-cli-work-'));
    const stageDir = await mkdtemp(join(tmpdir(), 'sidedoor-cli-stage-'));
    await chmod(workDir, 0o700);
    await chmod(stageDir, 0o700);

    let claudeLease: ClaudeConfigLease | null = null;
    let agyConversationId: string | null = null;
    let primaryError: unknown;
    let cleanedUp = false;
    let usage: TokenUsage = emptyUsage();
    let streamedText = '';
    let terminalFailure: string | null = null;
    let stderr = '';
    let finished = false;
    let outputFile: string | undefined;

    const runCleanup = async (): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;
      const cleanupErrors: unknown[] = [];
      if (claudeLease) {
        try {
          claudeLease.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (request.provider === 'agy' && agyConversationId) {
        try {
          const agyCommand = this.commands?.agy ?? 'agy';
          const cleanEnv = scrubBridgeEnvironment(this.env, ['AGY_HOME', 'ANTIGRAVITY_HOME']);
          for await (const chunk of this.controlRunner.stream({
            command: agyCommand,
            args: ['conversations', 'clean', '--yes', agyConversationId],
            environment: cleanEnv,
            timeoutMs: 10_000,
            maxOutputBytes: 64 * 1024,
          })) {
            void chunk;
          }
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const dir of [workDir, stageDir]) {
        try {
          await rm(dir, { recursive: true, force: true });
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (cleanupErrors.length > 0) {
        const cleanupError = new CliBridgeError(
          'cleanup_failed',
          `${request.provider}: host execution cleanup failed`,
          { cause: new AggregateError(cleanupErrors, 'CLI cleanup failed') },
        );
        if (primaryError) {
          throw new AggregateError([primaryError, cleanupError], 'CLI execution and cleanup failed', {
            cause: cleanupError,
          });
        }
        throw cleanupError;
      }
    };

    try {
      const paths: CliInvocationPaths = {};
      if (request.provider === 'codex') {
        outputFile = join(stageDir, 'answer.txt');
        paths.outputFile = outputFile;
        paths.codexDocumentVersion = codexDocumentVersion;
        paths.codexDocumentProviderId = codexDocumentProviderId;
        if (attachments.length > 0) {
          const imageFiles: string[] = [];
          for (const attachment of attachments) {
            const file = join(stageDir, attachment.name);
            await writeFile(file, attachment.bytes, { mode: 0o600 });
            imageFiles.push(file);
          }
          paths.imageFiles = imageFiles;
        }
      }
      if (request.jsonSchema && (request.provider === 'codex' || request.provider === 'agy')) {
        const schemaFile = join(stageDir, 'schema.json');
        await writeFile(schemaFile, JSON.stringify(request.jsonSchema.schema), { mode: 0o600 });
        paths.schemaFile = schemaFile;
      }

      const previewSpec = buildCliInvocationSpec(request, paths);
      if (request.provider === 'agy' && previewSpec.agySettingsJson) {
        const settingsFile = join(stageDir, 'agy-settings.json');
        await writeFile(settingsFile, previewSpec.agySettingsJson, { mode: 0o600 });
        paths.agySettingsFile = settingsFile;
      }

      const spec = buildCliInvocationSpec(request, paths);
      const effectiveModel = spec.effectiveModel;
      const command = this.commands?.[request.provider] ?? spec.command;
      let env = scrubBridgeEnvironment(this.env, spec.envKeys, spec.stripEnvKeys);
      if (request.provider === 'claude-code') {
        claudeLease = await acquireClaudeConfigLease(this.env, env);
        env = claudeLease.env;
      } else if (request.provider === 'codex') {
        env.CODEX_HOME = createCodexRequestHome(this.env, stageDir);
      }

      const decoder =
        request.provider === 'codex'
          ? new CodexOutputDecoder(maxOutputBytes)
          : request.provider === 'agy'
            ? new AgyOutputDecoder({ maximumLineChars: maxOutputBytes })
            : new ClaudeOutputDecoder({ maximumLineChars: maxOutputBytes });

      let delivering = false;
      const handleEvents = function* (events: Iterable<CliOutputEvent>): Generator<CliExecStreamEvent> {
        for (const event of events) {
          delivering = true;
          if (event.type === 'text') {
            streamedText += event.text;
            yield { type: 'text', text: event.text };
          } else if (event.type === 'usage') {
            usage = { ...event.usage };
            yield { type: 'usage', usage };
          } else if (event.type === 'failure') {
            terminalFailure = event.message;
            yield { type: 'failure', message: event.message };
          }
          delivering = false;
        }
      };

      try {
        for await (const chunk of this.execRunner.stream({
          command,
          args: spec.args,
          cwd: workDir,
          environment: env,
          input: spec.stdin,
          signal,
          timeoutMs,
          maxOutputBytes: Math.max(maxOutputBytes, 16 * 1024 * 1024),
        })) {
          if (chunk.channel === 'stderr') {
            stderr = (stderr + chunk.text).slice(-4096);
            continue;
          }
          if (request.provider === 'agy' && !agyConversationId) {
            const match = AGY_CONVERSATION_ID_PATTERN.exec(chunk.text);
            if (match?.[1]) agyConversationId = match[1];
          }
          yield* handleEvents(decoder.push(chunk.text));
        }
        finished = true;
        yield* handleEvents(decoder.finish(request.provider !== 'claude-code'));
      } catch (error) {
        const reason = decoder instanceof CodexOutputDecoder ? decoder.pendingFailure : undefined;
        const processLeft = error instanceof ProcessExecutionError && error.code === 'cleanup_failed';
        // A reader that stopped at an event takes no other one, and waiting for it would skip the cleanup.
        // A reader that stops at this one gets no error, and must hear of a process that is left behind.
        if (reason && !delivering && !processLeft) yield { type: 'failure', message: reason };
        throw error;
      }

      if (terminalFailure) {
        throw new CliBridgeError('exit_failed', `${request.provider}: ${terminalFailure}`);
      }

      let finalText = streamedText;
      if (request.provider === 'codex' && outputFile) {
        try {
          finalText = await readBoundedFile(outputFile, maxOutputBytes);
        } catch (error) {
          if (error instanceof CliBridgeError) throw error;
          // If Codex wrote no output file despite clean exit, fall back to decoded assistant text.
          if (!streamedText) {
            throw new CliBridgeError('protocol_error', 'Codex completed without producing a final answer.', {
              cause: error,
            });
          }
        }
      }
      if (!finalText) {
        throw new CliBridgeError(
          'protocol_error',
          `${request.provider}: no output produced (empty response). ${stderr.trim()}`.trim(),
        );
      }

      await runCleanup();
      yield {
        type: 'done',
        ok: true,
        finalText,
        model: effectiveModel,
        exitCode: 0,
        usage,
      };
    } catch (error) {
      if (!finished && error instanceof ProcessExecutionError) {
        const detail = stderr.trim() || error.message;
        const code =
          error.code === 'start_failed'
            ? 'start_failed'
            : error.code === 'output_limit'
              ? 'output_limit'
              : error.code === 'busy'
                ? 'busy'
                : error.code === 'cleanup_failed'
                  ? 'cleanup_failed'
                  : 'exit_failed';
        primaryError = new CliBridgeError(code, `${request.provider}: ${detail}`, {
          exitCode: error.exitCode,
          cause: error,
        });
      } else if (error instanceof CliProtocolError) {
        primaryError = new CliBridgeError('protocol_error', `${request.provider}: ${error.message}`, {
          cause: error,
        });
      } else if (error instanceof CliBridgeError) {
        primaryError = error;
      } else if (signal?.aborted) {
        primaryError = new CliBridgeError('aborted', `${request.provider}: execution aborted`, {
          cause: error,
        });
      } else {
        primaryError = new CliBridgeError(
          'exit_failed',
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      }
      throw primaryError;
    } finally {
      await runCleanup();
    }
  }
}
