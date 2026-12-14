import { expect, it } from 'vitest';
import { AgyOutputDecoder, CliProtocolError, type CliOutputEvent } from '../../../src/runtime/process/cli';

const line = (value: unknown) => JSON.stringify(value) + '\n';
const init = {
  event: 'init',
  conversation_id: 'conv-1',
  init: { model: 'gemini-4-neon-medium', cwd: '/tmp/workspace', tools: ['run_command'] },
};
const step = (step_index: number, step_type: string, extra: Record<string, unknown> = {}) => ({
  event: 'step_update',
  step_update: { conversation_id: 'conv-1', step_index, step_type, ...extra },
});
const completed = {
  event: 'result',
  result: {
    conversation_id: 'conv-1',
    status: 'SUCCESS',
    response: 'Hello 🌎\n',
    duration_seconds: 1.5,
    num_turns: 1,
    usage: {
      input_tokens: 18541,
      output_tokens: 25,
      thinking_tokens: 23,
      cache_read_tokens: 8113,
      total_tokens: 18566,
    },
  },
};
const content = (events: CliOutputEvent[]) =>
  events
    .filter((event) => event.type === 'text')
    .map((event) => event.text)
    .join('');

it('preserves streamed answers and terminal usage across every transport split', () => {
  const wire = [
    init,
    step(0, 'user_input', { state: 'DONE' }),
    step(1, 'tool', {
      state: 'DONE',
      tool_name: 'run_command',
      text_delta: 'private tool text',
      tool_info: { name: 'run_command', output: 'private command output' },
    }),
    step(2, 'agent_response', { state: 'ACTIVE', text_delta: 'Hello ' }),
    step(2, 'agent_response', {
      state: 'DONE',
      text_delta: '🌎\n',
      usage: { input_tokens: 100, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 0 },
    }),
    step(3, 'checkpoint', { state: 'DONE', text_delta: 'internal checkpoint' }),
    completed,
  ]
    .map(line)
    .join('')
    .trimEnd();
  for (let split = 0; split <= wire.length; split++) {
    const decoder = new AgyOutputDecoder();
    const events = [
      ...decoder.push(wire.slice(0, split)),
      ...decoder.push(wire.slice(split)),
      ...decoder.finish(),
    ];
    expect(content(events)).toBe('Hello 🌎\n');
    expect(events.filter((event) => event.type === 'usage')).toEqual([
      {
        type: 'usage',
        usage: {
          inputTokens: 18541,
          outputTokens: 25,
          cachedInputTokens: 8113,
          cacheWriteTokens: null,
          reasoningTokens: 23,
        },
      },
    ]);
  }
});

it('falls back to result response when no non-empty deltas streamed without inventing usage', () => {
  const decoder = new AgyOutputDecoder();
  expect([
    ...decoder.push(
      line(step(1, 'agent_response', { state: 'ACTIVE', text_delta: '' })) +
        line({ event: 'result', result: { status: 'SUCCESS', response: '  answer  ' } }),
    ),
    ...decoder.finish(),
  ]).toEqual([{ type: 'text', text: '  answer  ' }]);
});

it('delivers failed terminal measurements before failure and drains an unterminated record', () => {
  const decoder = new AgyOutputDecoder();
  expect([
    ...decoder.push(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'ERROR',
          response: 'ignored partial response',
          error: 'invalid model selection',
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            thinking_tokens: 0,
            cache_read_tokens: 0,
          },
        },
      }),
    ),
  ]).toEqual([]);
  const events = [...decoder.finish(false)];
  expect(events).toEqual([
    {
      type: 'usage',
      usage: {
        inputTokens: 10,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: null,
        reasoningTokens: 0,
      },
    },
    { type: 'failure', message: 'invalid model selection' },
  ]);
  expect(content(events)).toBe('');
});

it('truncates oversized failure messages and supplies a fallback when error text is absent', () => {
  const longError = 'x'.repeat(5000);
  const decoder = new AgyOutputDecoder();
  const events = [
    ...decoder.push(line({ event: 'result', result: { status: 'ERROR', error: longError } })),
    ...decoder.finish(),
  ];
  expect(events).toEqual([{ type: 'failure', message: longError.slice(-4096) }]);

  const fallback = new AgyOutputDecoder();
  expect([
    ...fallback.push(line({ event: 'result', result: { status: 'CANCELED' } })),
    ...fallback.finish(),
  ]).toEqual([{ type: 'failure', message: 'Antigravity execution failed (CANCELED)' }]);
});

it('requires completion on success but allows draining a failed transport', () => {
  const missing = new AgyOutputDecoder();
  expect([
    ...missing.push(line(step(1, 'agent_response', { state: 'DONE', text_delta: 'partial' }))),
  ]).toEqual([{ type: 'text', text: 'partial' }]);
  expect(() => [...missing.finish()]).toThrow('completion');

  const drained = new AgyOutputDecoder();
  expect([
    ...drained.push(line(step(1, 'agent_response', { state: 'DONE', text_delta: 'partial' }))),
  ]).toEqual([{ type: 'text', text: 'partial' }]);
  expect([...drained.finish(false)]).toEqual([]);
});

it('rejects conflicting step types, duplicate completed steps, and output after completion', () => {
  expect(() => [
    ...new AgyOutputDecoder().push(
      line(step(1, 'tool', { state: 'DONE' })) +
        line(step(1, 'agent_response', { state: 'DONE', text_delta: 'spoofed' })),
    ),
  ]).toThrow(CliProtocolError);

  expect(() => [
    ...new AgyOutputDecoder().push(
      line(step(1, 'agent_response', { state: 'DONE', text_delta: 'first' })) +
        line(step(1, 'agent_response', { state: 'DONE', text_delta: 'replay' })),
    ),
  ]).toThrow(CliProtocolError);

  const decoder = new AgyOutputDecoder();
  const observed: CliOutputEvent[] = [];
  expect(() => {
    for (const event of decoder.push(line(completed) + line(completed))) observed.push(event);
  }).toThrow(CliProtocolError);
  expect(observed[0]).toMatchObject({ type: 'usage', usage: { inputTokens: 18541, outputTokens: 25 } });
});

it('bounds records and rejects malformed envelopes', () => {
  expect(() => [...new AgyOutputDecoder({ maximumLineChars: 4 }).push('12345')]).toThrow('limit');
  for (const wire of [
    line(null),
    line([]),
    line({ type: 'result' }),
    line({ event: 'init', init: 'bad' }),
    line({ event: 'step_update' }),
    line({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: -1 } }),
    line({
      event: 'step_update',
      step_update: { step_type: 'agent_response', step_index: 0, text_delta: 42 },
    }),
    line({ event: 'result' }),
    line({ event: 'result', result: {} }),
    'plain text\n',
  ]) {
    expect(() => [...new AgyOutputDecoder().push(wire)]).toThrow(CliProtocolError);
  }
  const truncated = new AgyOutputDecoder();
  expect([...truncated.push('{"event":"result"')]).toEqual([]);
  expect(() => [...truncated.finish(false)]).toThrow(CliProtocolError);
});
