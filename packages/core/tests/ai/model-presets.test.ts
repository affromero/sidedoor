import { expect, it } from 'vitest';
import {
  CLI_PROVIDERS,
  modelPresets,
  modelSuggestions,
  providerDescriptors,
} from '../../src/ai/configuration/catalog';

it('offers Standard Muse without silently enrolling callers in Contributor training', () => {
  expect(modelPresets('meta')).toEqual([
    expect.objectContaining({
      id: 'muse-spark-1.3',
      contextWindow: 1048576,
      maxOutputTokens: null,
      pricing: { inputPerMTok: 1.25, outputPerMTok: 4.25 },
    }),
  ]);
  expect(modelSuggestions('meta')).toEqual(['muse-spark-1.3']);
});

it('isolates consumer pricing enrichment and model ordering', () => {
  const original = modelPresets('groq');
  const consumer = modelPresets('groq');
  consumer[0]!.pricing!.inputPerMTok = 999;
  consumer.reverse();
  consumer.pop();
  expect(modelPresets('groq')).toEqual(original);
});

it('distinguishes discovery-only presets from an unknown provider', () => {
  expect(modelPresets('codex')).toEqual([]);
  expect(() => modelPresets('unconfigured-provider')).toThrow('Unknown model preset provider');
});

it('offers current OpenAI models to document assistants and Codex', () => {
  const current = [
    'gpt-6.3-astra',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
  ];
  for (const provider of ['openai', 'codex']) {
    const suggestions = modelSuggestions(provider, 'document');
    expect(suggestions[0]).toBe('gpt-6.3-astra');
    expect(suggestions).toEqual(expect.arrayContaining(current));
  }
  expect(modelPresets('openai')).toEqual(
    expect.arrayContaining(
      current.map((id) =>
        expect.objectContaining({
          id,
          contextWindow: 1050000,
          maxOutputTokens: 128000,
          isReasoning: true,
        }),
      ),
    ),
  );
  expect(modelSuggestions('openai')).toEqual(
    expect.arrayContaining(['gpt-4.1-mini', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra']),
  );
  expect(modelSuggestions('codex')).toEqual(
    expect.arrayContaining(['codex', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']),
  );
});

it('offers current Claude API models and updated Claude Code aliases', () => {
  const current = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
  expect(modelSuggestions('anthropic', 'document').slice(0, 4)).toEqual(current);
  expect(modelSuggestions('claude-code', 'document')).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
  expect(modelSuggestions('claude-code')).toEqual(['sonnet', 'opus', 'fable', 'haiku']);
  expect(modelPresets('anthropic')).toEqual(
    expect.arrayContaining(
      current.map((id) => expect.objectContaining({ id, contextWindow: 1000000, maxOutputTokens: 128000 })),
    ),
  );
  expect(modelPresets('claude-code')).toEqual([
    expect.objectContaining({
      id: 'haiku',
      shortDisplayName: 'Haiku 5.5',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      isReasoning: true,
    }),
    expect.objectContaining({
      id: 'sonnet',
      shortDisplayName: 'Sonnet 5.5',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      isReasoning: true,
    }),
    expect.objectContaining({
      id: 'opus',
      shortDisplayName: 'Opus 5.5',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      isReasoning: true,
    }),
    expect.objectContaining({
      id: 'fable',
      shortDisplayName: 'Fable 5.2',
      tier: 'max',
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      isReasoning: true,
    }),
  ]);
});

it('exposes Antigravity CLI models consistently across presets, suggestions, and descriptors', () => {
  expect(CLI_PROVIDERS.agy).toBe('agy');
  const presets = modelPresets('agy');
  const presetIds = new Set(presets.map((model) => model.id));
  const document = modelSuggestions('agy', 'document');
  const extraction = modelSuggestions('agy');
  expect(document).toEqual(
    expect.arrayContaining([
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-4-carbon-high',
      'gemini-4-hydrogen-medium',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-high',
    ]),
  );
  expect(document.every((id) => presetIds.has(id))).toBe(true);
  expect(extraction.every((id) => presetIds.has(id))).toBe(true);
  expect(presets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'gemini-4-neon-medium',
        contextWindow: 512000,
        maxOutputTokens: 65536,
        isReasoning: true,
      }),
      expect.objectContaining({
        id: 'gemini-pro-orchestrator-neon',
        contextWindow: 512000,
        maxOutputTokens: null,
        isReasoning: true,
      }),
      expect.objectContaining({
        id: 'claude-opus-5-5-high',
        contextWindow: 1000000,
        maxOutputTokens: 128000,
        isReasoning: true,
      }),
    ]),
  );
  const descriptor = providerDescriptors().find((provider) => provider.id === 'agy');
  expect(descriptor).toMatchObject({
    id: 'agy',
    transport: 'cli',
    fields: [],
  });
  expect(descriptor?.models.map((model) => model.id)).toEqual(extraction);
});

it('preserves first-model extraction defaults independently of document suggestions and caller mutation', () => {
  const extraction = modelSuggestions('openai');
  const document = modelSuggestions('openai', 'document');
  expect(extraction[0]).toBe('gpt-4.1-mini');
  expect(modelSuggestions('anthropic')[0]).toBe('claude-haiku-4-5-20251001');
  expect(modelSuggestions('anthropic')).toContain('claude-sonnet-4-6');
  expect(modelSuggestions('anthropic')).toContain('claude-fable-5-2');
  expect(document[0]).toBe('gpt-6.3-astra');
  expect(document).toEqual(
    expect.arrayContaining(['gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna']),
  );
  document.length = 0;
  expect(modelSuggestions('openai', 'document')).toContain('gpt-6.3-astra');
  expect(modelSuggestions('openai')).toEqual(extraction);
});
