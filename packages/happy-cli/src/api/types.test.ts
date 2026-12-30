import { describe, expect, it } from 'vitest';
import { UserMessageSchema } from './types';

describe('UserMessageSchema message meta', () => {
  it('keeps the App\'s thinking effort alongside model and permission mode', () => {
    const parsed = UserMessageSchema.parse({
      role: 'user',
      content: { type: 'text', text: 'Run on Antigravity' },
      meta: {
        permissionMode: 'default',
        model: 'gemini-4-neon',
        effort: 'high',
      },
    });

    expect(parsed.meta).toEqual({
      permissionMode: 'default',
      model: 'gemini-4-neon',
      effort: 'high',
    });
  });

  it('keeps the schema passthrough alongside effort', () => {
    const parsed = UserMessageSchema.parse({
      role: 'user',
      content: { type: 'text', text: 'x' },
      meta: { effort: 'low', notARecognizedField: true },
    });

    expect(parsed.meta).toEqual({ effort: 'low', notARecognizedField: true });
  });
});

describe('UserMessageSchema content', () => {
  it('accepts a skill tool_call_request control block', () => {
    const parsed = UserMessageSchema.parse({
      role: 'user',
      content: {
        type: 'content',
        blocks: [
          { type: 'text', text: '/code-review' },
          { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
        ],
      },
    });
    expect(parsed.content).toMatchObject({
      type: 'content',
      blocks: [
        { type: 'text', text: '/code-review' },
        { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
      ],
    });
  });
});
