import type { Capability, ProviderDescriptor } from '../browser';
import { providerCredentials } from '../../providers/catalog';
import { documentSuggestions } from './model-presets';
export { modelPresets, type ModelPreset } from './model-presets';

export interface ModelInfo {
  id: string;
  name: string;
  costPer1kInput: number;
  costPer1kOutput: number;
}
export interface ProviderMeta {
  displayName: string;
  models: ModelInfo[];
  allowCustomModel?: boolean;
  allowCustomBaseUrl?: boolean;
  defaultBaseUrl?: string;
}

/** Existing extraction presets. Runtime discovery supplies additional models without changing app defaults. */
const definitions = {
  anthropic: {
    displayName: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    allowCustomModel: true,
    allowCustomBaseUrl: true,
    models: [
      {
        id: 'claude-haiku-4-5-20251001',
        name: 'Claude Haiku 4.5',
        costPer1kInput: 0.001,
        costPer1kOutput: 0.005,
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        costPer1kInput: 0.003,
        costPer1kOutput: 0.015,
      },
      {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        costPer1kInput: 0.0001,
        costPer1kOutput: 0.0005,
      },
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        costPer1kInput: 0.002,
        costPer1kOutput: 0.01,
      },
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        costPer1kInput: 0.004,
        costPer1kOutput: 0.02,
      },
      {
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2',
        costPer1kInput: 0.008,
        costPer1kOutput: 0.04,
      },
    ],
  },
  openai: {
    displayName: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    allowCustomModel: true,
    allowCustomBaseUrl: true,
    models: [
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', costPer1kInput: 0.0004, costPer1kOutput: 0.0016 },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna', costPer1kInput: 0.0001, costPer1kOutput: 0.0005 },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', costPer1kInput: 0.001, costPer1kOutput: 0.005 },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', costPer1kInput: 0.002, costPer1kOutput: 0.01 },
      { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', costPer1kInput: 0.008, costPer1kOutput: 0.04 },
    ],
  },
  ollama: {
    displayName: 'Ollama',
    allowCustomModel: true,
    allowCustomBaseUrl: true,
    defaultBaseUrl: 'http://localhost:11434/v1',
    models: [],
  },
  llamacpp: {
    displayName: 'llama.cpp',
    allowCustomModel: true,
    allowCustomBaseUrl: true,
    defaultBaseUrl: 'http://localhost:8080/v1',
    models: [],
  },
  vllm: {
    displayName: 'vLLM',
    allowCustomModel: true,
    allowCustomBaseUrl: true,
    defaultBaseUrl: 'http://localhost:8000/v1',
    models: [],
  },
  google: {
    displayName: 'Google',
    allowCustomModel: true,
    models: [
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', costPer1kInput: 0.00015, costPer1kOutput: 0.0035 },
    ],
  },
  'claude-code': {
    displayName: 'Claude Code (Max)',
    allowCustomModel: true,
    models: [
      { id: 'sonnet', name: 'Claude Sonnet (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'opus', name: 'Claude Opus (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'fable', name: 'Claude Fable (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'haiku', name: 'Claude Haiku (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
    ],
  },
  codex: {
    displayName: 'OpenAI Codex (CLI)',
    allowCustomModel: true,
    models: [
      { id: 'codex', name: 'Codex CLI', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna (via CLI)', costPer1kInput: 0, costPer1kOutput: 0 },
    ],
  },
  agy: {
    displayName: 'Antigravity (CLI)',
    allowCustomModel: true,
    models: [
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', costPer1kInput: 0, costPer1kOutput: 0 },
      {
        id: 'gemini-4-carbon-medium',
        name: 'Gemini 4 Carbon (Medium)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', costPer1kInput: 0, costPer1kOutput: 0 },
      {
        id: 'gemini-4-hydrogen-medium',
        name: 'Gemini 4 Hydrogen (Medium)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      {
        id: 'gemini-4-hydrogen-high',
        name: 'Gemini 4 Hydrogen (High)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      {
        id: 'gemini-4-hydrogen-xhigh',
        name: 'Gemini 4 Hydrogen (XHigh)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', costPer1kInput: 0, costPer1kOutput: 0 },
      {
        id: 'gemini-pro-orchestrator-neon',
        name: 'Orchestrator (Neon)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', costPer1kInput: 0, costPer1kOutput: 0 },
      {
        id: 'gemini-pro-orchestrator-argon',
        name: 'Orchestrator (Argon)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      {
        id: 'claude-opus-5-5-medium',
        name: 'Claude Opus 5.5 (Medium)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', costPer1kInput: 0, costPer1kOutput: 0 },
      { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)', costPer1kInput: 0, costPer1kOutput: 0 },
      {
        id: 'claude-sonnet-5-5-medium',
        name: 'Claude Sonnet 5.5 (Medium)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      {
        id: 'claude-sonnet-5-5-high',
        name: 'Claude Sonnet 5.5 (High)',
        costPer1kInput: 0,
        costPer1kOutput: 0,
      },
      { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)', costPer1kInput: 0, costPer1kOutput: 0 },
    ],
  },
  meta: {
    displayName: 'Meta (Muse)',
    defaultBaseUrl: 'https://api.meta.ai/v1',
    models: [
      {
        id: 'muse-spark-1.3',
        name: 'Muse Spark 1.3 (Standard)',
        costPer1kInput: 0.00125,
        costPer1kOutput: 0.00425,
      },
    ],
  },
} satisfies Record<string, ProviderMeta>;
export type ProviderId = keyof typeof definitions;
export const PROVIDER_IDS = Object.keys(definitions) as ProviderId[];
export const PROVIDER_METADATA: Record<string, ProviderMeta> = definitions;
export const CLI_PROVIDERS: Record<string, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  agy: 'agy',
};
export const LOCAL_PROVIDER_IDS = ['ollama', 'llamacpp', 'vllm'] as const;
export const LOCAL_PROVIDERS = new Set<string>(LOCAL_PROVIDER_IDS);

export function modelSuggestions(
  provider: string,
  profile: 'document' | 'extraction' = 'extraction',
): string[] {
  if (profile === 'document' && documentSuggestions[provider]) return [...documentSuggestions[provider]];
  const metadata = PROVIDER_METADATA[provider];
  if (!metadata) throw new Error(`Unknown model suggestion provider: ${provider}`);
  return metadata.models.map((model) => model.id);
}

export function providerDescriptors(): ProviderDescriptor[] {
  return Object.entries(PROVIDER_METADATA).map(([id, metadata]) => {
    const cli = Boolean(CLI_PROVIDERS[id]);
    const capabilities: Capability[] = ['text', 'vision', 'structured'];
    if (!cli) capabilities.push('tools');
    if (['anthropic', 'google', 'claude-code', 'codex', 'agy'].includes(id)) capabilities.push('web');
    return {
      id,
      label: metadata.displayName,
      transport: cli ? 'cli' : LOCAL_PROVIDERS.has(id) ? 'local' : 'api',
      capabilities,
      fields: [
        ...providerCredentials(id, 'text').fields.map((field) => ({
          ...field,
          label: field.id === 'apiKey' ? 'API key' : field.label,
        })),
        ...(metadata.allowCustomBaseUrl
          ? [
              {
                id: 'baseUrl',
                label: 'API endpoint',
                kind: 'string' as const,
                secret: false,
                required: false,
                placeholder: metadata.defaultBaseUrl,
              },
              {
                id: 'compatibleApiKey',
                label: 'Custom endpoint API key',
                kind: 'string' as const,
                secret: true,
                required: false,
              },
              {
                id: 'allowAnonymous',
                label: 'Endpoint needs no API key',
                kind: 'boolean' as const,
                secret: false,
                required: false,
              },
            ]
          : []),
      ].filter((field) => field.id !== 'allowAnonymous' || id !== 'anthropic'),
      models: metadata.models.map((model) => ({ id: model.id, label: model.name, capabilities })),
    };
  });
}
