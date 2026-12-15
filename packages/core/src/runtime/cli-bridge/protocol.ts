import { z } from 'zod';
import type { TokenUsage } from '../../ai/index';

export const CLI_BRIDGE_PROTOCOL_VERSION = 1 as const;

export const CLI_BRIDGE_PROVIDERS = ['claude-code', 'codex', 'agy'] as const;
export type CliBridgeProvider = (typeof CLI_BRIDGE_PROVIDERS)[number];

export const CLI_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type CliEffortLevel = (typeof CLI_EFFORT_LEVELS)[number];

export const CLI_AUTH_MODES = ['subscription', 'api_key', 'unknown'] as const;
export type CliAuthMode = (typeof CLI_AUTH_MODES)[number];

export const CLI_READINESS_STATES = ['ready', 'not_installed', 'not_authenticated', 'unreachable'] as const;
export type CliReadiness = (typeof CLI_READINESS_STATES)[number];

export const CLI_ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type CliAttachmentMimeType = (typeof CLI_ATTACHMENT_MIME_TYPES)[number];

export const cliBridgeProviderSchema = z.enum(CLI_BRIDGE_PROVIDERS);
export const cliEffortSchema = z.enum(CLI_EFFORT_LEVELS);
export const cliAuthModeSchema = z.enum(CLI_AUTH_MODES);
export const cliReadinessSchema = z.enum(CLI_READINESS_STATES);

export const cliAttachmentSchema = z
  .object({
    mimeType: z.enum(CLI_ATTACHMENT_MIME_TYPES),
    base64: z.string().min(1),
    documentPage: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type CliAttachmentInput = z.infer<typeof cliAttachmentSchema>;

export const cliJsonSchemaSpecSchema = z
  .object({
    name: z.string().min(1).max(128),
    schema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type CliJsonSchemaSpec = z.infer<typeof cliJsonSchemaSpecSchema>;

export const cliHealthResponseSchema = z
  .object({
    ok: z.literal(true),
    protocolVersion: z.literal(CLI_BRIDGE_PROTOCOL_VERSION),
  })
  .strict();
export type CliHealthResponse = z.infer<typeof cliHealthResponseSchema>;

export const cliStatusRequestSchema = z
  .object({
    provider: cliBridgeProviderSchema,
  })
  .strict();
export type CliStatusRequest = z.infer<typeof cliStatusRequestSchema>;

export const cliStatusResponseSchema = z
  .object({
    provider: cliBridgeProviderSchema,
    readiness: cliReadinessSchema,
    authMode: cliAuthModeSchema,
    version: z.string().nullable(),
    detail: z.string().nullable(),
  })
  .strict();
export type CliStatusResponse = z.infer<typeof cliStatusResponseSchema>;

export const cliModelOptionSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    isDefault: z.boolean(),
    defaultEffort: cliEffortSchema.nullable(),
    effortOptions: z.array(cliEffortSchema),
  })
  .strict();
export type CliModelOption = z.infer<typeof cliModelOptionSchema>;

export const cliModelsRequestSchema = z
  .object({
    provider: cliBridgeProviderSchema,
  })
  .strict();
export type CliModelsRequest = z.infer<typeof cliModelsRequestSchema>;

export const cliModelsResponseSchema = z
  .object({
    provider: cliBridgeProviderSchema,
    version: z.string().nullable(),
    source: z.enum(['live', 'configured', 'curated']),
    defaultModel: z.string().nullable(),
    defaultEffort: cliEffortSchema.nullable(),
    models: z.array(cliModelOptionSchema),
    error: z.string().nullable(),
  })
  .strict();
export type CliModelsResponse = z.infer<typeof cliModelsResponseSchema>;

export const cliUsageWindowSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    usedPercent: z.number().min(0).max(100),
    resetAt: z.string().nullable(),
    limitWindowSeconds: z.number().int().positive().nullable(),
    subscriptionScope: z.enum(['account', 'model', 'unknown']),
    subscriptionModel: z.string().nullable(),
    unbounded: z.boolean().optional(),
  })
  .strict();
export type CliUsageWindow = z.infer<typeof cliUsageWindowSchema>;

export const cliUsageRequestSchema = z
  .object({
    provider: cliBridgeProviderSchema,
    accountDomain: z.string().min(1).max(128).optional(),
  })
  .strict();
export type CliUsageRequest = z.infer<typeof cliUsageRequestSchema>;

export const cliUsageResponseSchema = z
  .object({
    provider: cliBridgeProviderSchema,
    status: z.enum(['ready', 'unavailable', 'error']),
    authMode: cliAuthModeSchema,
    planLabel: z.string().nullable(),
    accountBinding: z.string().nullable(),
    windows: z.array(cliUsageWindowSchema),
    limitReached: z.boolean(),
    subscriptionIncomplete: z.boolean(),
    refreshedAt: z.string(),
    error: z.string().nullable(),
  })
  .strict();
export type CliUsageResponse = z.infer<typeof cliUsageResponseSchema>;

export const cliExecRequestSchema = z
  .object({
    provider: cliBridgeProviderSchema,
    model: z.string().min(1).max(128).optional(),
    effort: cliEffortSchema.optional(),
    systemPrompt: z.string().optional(),
    prompt: z.string().min(1),
    streaming: z.boolean().optional(),
    useWebSearch: z.boolean().optional(),
    jsonSchema: cliJsonSchemaSpecSchema.optional(),
    attachments: z.array(cliAttachmentSchema).max(100).optional(),
    maxOutputBytes: z
      .number()
      .int()
      .min(1)
      .max(16 * 1024 * 1024)
      .optional(),
    timeoutMs: z.number().int().min(1_000).max(900_000).optional(),
    applicationContract: z.string().max(4096).optional(),
  })
  .strict();
export type CliExecRequest = z.infer<typeof cliExecRequestSchema>;

const tokenUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable().optional(),
    cacheWriteTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

export const CLI_BRIDGE_ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'bad_request',
  'busy',
  'unavailable',
  'start_failed',
  'exit_failed',
  'output_limit',
  'protocol_error',
  'cleanup_failed',
  'timeout',
  'aborted',
] as const;
export type CliBridgeErrorCode = (typeof CLI_BRIDGE_ERROR_CODES)[number];

export const cliExecStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping') }).strict(),
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z.object({ type: z.literal('usage'), usage: tokenUsageSchema }).strict(),
  z.object({ type: z.literal('failure'), message: z.string() }).strict(),
  z
    .object({
      type: z.literal('done'),
      ok: z.boolean(),
      finalText: z.string().nullable(),
      model: z.string().nullable(),
      exitCode: z.number().int().nullable(),
      code: z.enum(CLI_BRIDGE_ERROR_CODES).optional(),
      error: z.string().nullable().optional(),
      usage: tokenUsageSchema.nullable().optional(),
    })
    .strict(),
]);
export type CliExecStreamEvent = z.infer<typeof cliExecStreamEventSchema>;

export interface CliExecResult {
  content: string;
  model: string | null;
  usage: TokenUsage;
}

export class CliBridgeError extends Error {
  constructor(
    public readonly code: CliBridgeErrorCode,
    message: string,
    public readonly options?: { exitCode?: number | null; statusCode?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CliBridgeError';
  }

  get exitCode(): number | null {
    return this.options?.exitCode ?? null;
  }

  get statusCode(): number | undefined {
    return this.options?.statusCode;
  }
}

export function isCliBridgeCleanupError(error: unknown): boolean {
  if (error instanceof CliBridgeError && error.code === 'cleanup_failed') return true;
  if (error instanceof AggregateError) return error.errors.some(isCliBridgeCleanupError);
  if (error instanceof Error && 'cause' in error && error.cause) return isCliBridgeCleanupError(error.cause);
  return false;
}
