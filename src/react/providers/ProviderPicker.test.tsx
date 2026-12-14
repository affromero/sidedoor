// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { expect, it } from 'vitest';
import type { ProviderDescriptor } from '../../../packages/core/src/ai/browser';
import { ProviderPicker, type ProviderSelectionDraft } from './ProviderPicker';

const api: ProviderDescriptor = {
  id: 'api',
  label: 'API',
  transport: 'api',
  capabilities: ['vision'],
  fields: [{ id: 'apiKey', label: 'API key', secret: true, required: true, kind: 'string' }],
  models: [
    { id: 'camera', label: 'Vision model', capabilities: ['vision'] },
    { id: 'text', label: 'Text model', capabilities: ['text'] },
  ],
};
const cli: ProviderDescriptor = {
  ...api,
  id: 'cli',
  label: 'CLI',
  transport: 'cli',
  fields: [],
};

it('offers compatible models and clears a draft key and model when switching transport', () => {
  function Form() {
    const [value, setValue] = useState<ProviderSelectionDraft>({
      provider: 'api',
      model: 'camera',
      credentials: { apiKey: 'draft-key' },
    });
    return (
      <ProviderPicker
        providers={[api, cli, { ...api, id: 'text', label: 'Text only', capabilities: ['text'] }]}
        value={value}
        onChange={setValue}
        requiredCapabilities={['vision']}
        readiness={{ code: 'not_authenticated', checkedAt: 0 }}
      />
    );
  }
  render(<Form />);
  const provider = screen.getByLabelText('Provider');
  const model = screen.getByLabelText('Model');
  expect(within(provider).queryByRole('option', { name: 'Text only' })).toBeNull();
  expect(within(model).queryByRole('option', { name: 'Text model' })).toBeNull();
  expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('draft-key');
  fireEvent.change(provider, { target: { value: 'cli' } });
  expect(screen.queryByLabelText('API key')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Sign in');
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('');
  fireEvent.change(provider, { target: { value: 'api' } });
  expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
});

it('supports keyless Antigravity CLI selection alongside API providers and custom models', () => {
  const agy: ProviderDescriptor = {
    id: 'agy',
    label: 'Antigravity (CLI)',
    transport: 'cli',
    capabilities: ['text', 'vision', 'structured', 'web'],
    fields: [],
    models: [
      {
        id: 'gemini-4-neon-medium',
        label: 'Gemini 4 Neon (Medium)',
        capabilities: ['text', 'vision', 'structured', 'web'],
      },
      {
        id: 'claude-opus-5-5-high',
        label: 'Claude Opus 5.5 (High)',
        capabilities: ['text', 'vision', 'structured', 'web'],
      },
    ],
  };
  const openai: ProviderDescriptor = {
    id: 'openai',
    label: 'OpenAI',
    transport: 'api',
    capabilities: ['text', 'vision', 'structured', 'tools', 'web'],
    fields: [{ id: 'apiKey', label: 'API key', secret: true, required: true, kind: 'string' }],
    models: [
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        capabilities: ['text', 'vision', 'structured', 'tools', 'web'],
      },
    ],
  };
  function Form() {
    const [value, setValue] = useState<ProviderSelectionDraft>({
      provider: 'agy',
      model: 'gemini-4-neon-medium',
      credentials: {},
    });
    return (
      <ProviderPicker
        providers={[agy, openai]}
        value={value}
        onChange={setValue}
        requiredCapabilities={['text', 'web']}
        allowCustomModel={(descriptor) => descriptor.id === 'agy'}
      />
    );
  }
  render(<Form />);
  expect(screen.queryByLabelText('API key')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('CLI login');
  const model = screen.getByLabelText('Model') as HTMLInputElement;
  expect(model.value).toBe('gemini-4-neon-medium');
  fireEvent.change(model, { target: { value: 'gemini-4-neon-xhigh' } });
  expect(model.value).toBe('gemini-4-neon-xhigh');

  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
  expect(screen.getByLabelText('API key')).toBeTruthy();
  expect(within(screen.getByLabelText('Model')).getByRole('option', { name: 'GPT-6.3 Astra' })).toBeTruthy();
});
