import { describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState } from '@/api/types';
import { HappyAgentPermissionHandler } from './permissionHandler';

function createMockSession() {
  let agentState: AgentState = {};
  const session = {
    sendSessionProtocolMessage: vi.fn(),
    updateAgentState: vi.fn((handler: (state: AgentState) => AgentState) => {
      agentState = handler(agentState);
    }),
    rpcHandlerManager: {
      registerHandler: vi.fn(),
    },
  } as unknown as ApiSessionClient;
  return { session, getState: () => agentState };
}

const questionsInput = {
  questions: [{
    question: 'Who should review this change?',
    header: 'Reviewer',
    options: [
      { label: 'Steve', description: 'Owns the desktop app' },
      { label: 'Kirill', description: '' },
    ],
    multiSelect: false,
  }],
};

describe('HappyAgentPermissionHandler questions', () => {
  it('exposes AskUserQuestion as an AgentWire question and resolves it through the Agent API answer method', async () => {
    const { session, getState } = createMockSession();
    const created: unknown[] = [];
    const updated: Array<{ id: string; changes: unknown }> = [];
    const handler = new HappyAgentPermissionHandler(session, {
      onQuestion: (question) => created.push(question),
      onQuestionUpdated: (id, changes) => updated.push({ id, changes }),
    });

    const resultPromise = handler.requestPermission('call-q1', 'AskUserQuestion', questionsInput);
    expect(created).toEqual([{
      id: 'call-q1',
      status: 'pending',
      questions: [{
        id: 'q0',
        header: 'Reviewer',
        question: 'Who should review this change?',
        multiSelect: false,
        options: [
          { label: 'Steve', description: 'Owns the desktop app' },
          { label: 'Kirill', description: '' },
        ],
      }],
      answers: null,
    }]);
    expect(handler.getPendingQuestions()).toHaveLength(1);

    const answered = await handler.answerQuestion('call-q1', { q0: ['Steve'] });
    expect(answered).toMatchObject({
      id: 'call-q1',
      status: 'answered',
      answers: { q0: ['Steve'] },
    });
    expect(updated).toEqual([{
      id: 'call-q1',
      changes: { status: 'answered', answers: { q0: ['Steve'] } },
    }]);
    await expect(resultPromise).resolves.toMatchObject({
      decision: 'approved',
      updatedInput: {
        answers: { 'Who should review this change?': 'Steve' },
      },
    });
    expect(handler.getPendingQuestions()).toEqual([]);
    expect(getState().requests?.['call-q1']).toBeUndefined();
    expect(getState().completedRequests?.['call-q1']).toMatchObject({ status: 'approved' });
  });

  it('maps ordinary tool approvals to permission questions and resolves each choice', async () => {
    const { session } = createMockSession();
    const created: any[] = [];
    const handler = new HappyAgentPermissionHandler(session, {
      onQuestion: (question) => created.push(question),
    });
    const bash = handler.requestPermission('call-bash', 'bash', { command: 'rm -rf /tmp/x' });
    expect(created[0]).toMatchObject({
      id: 'call-bash',
      permission: { toolName: 'bash', input: { command: 'rm -rf /tmp/x' } },
      questions: [{
        id: 'permission',
        header: 'bash',
        question: 'rm -rf /tmp/x',
        options: [{ label: 'Allow' }, { label: 'Allow for session' }, { label: 'Deny' }],
      }],
    });
    const answered = await handler.answerQuestion('call-bash', { permission: ['Allow for session'] });
    expect(answered).toMatchObject({
      status: 'answered',
      answers: { permission: ['Allow for session'] },
    });
    await expect(bash).resolves.toMatchObject({ decision: 'approved_for_session' });

    const edit = handler.requestPermission('call-edit', 'write_file', { path: 'src/a.ts' });
    expect(created[1].questions[0].options).toEqual([
      { label: 'Allow' },
      { label: 'Allow all edits' },
      { label: 'Deny' },
    ]);
    await handler.answerQuestion('call-edit', { permission: ['Deny'] });
    await expect(edit).resolves.toMatchObject({ decision: 'denied' });
  });

  it('emits cancelled updates when the handler resets a pending question', async () => {
    const { session } = createMockSession();
    const updated: Array<{ id: string; changes: unknown }> = [];
    const handler = new HappyAgentPermissionHandler(session, {
      onQuestionUpdated: (id, changes) => updated.push({ id, changes }),
    });
    const pending = handler.requestPermission('call-q2', 'AskUserQuestion', questionsInput);
    handler.reset();
    await expect(pending).rejects.toThrow('Session reset');
    expect(updated).toEqual([{
      id: 'call-q2',
      changes: { status: 'cancelled', answers: null },
    }]);
    expect(handler.getPendingQuestions()).toEqual([]);
    await expect(handler.answerQuestion('call-q2', { q0: ['Steve'] })).rejects.toThrow('not found');
  });

  it('reports legacy permission RPC answers as question updates too', async () => {
    const { session } = createMockSession();
    const updated: Array<{ id: string; changes: unknown }> = [];
    const handler = new HappyAgentPermissionHandler(session, {
      onQuestionUpdated: (id, changes) => updated.push({ id, changes }),
    });
    const pending = handler.requestPermission('call-q3', 'AskUserQuestion', questionsInput);
    // The handler registers its permission RPC in the base constructor; capture the mock call.
    const register = (session.rpcHandlerManager.registerHandler as unknown as { mock: { calls: Array<[string, (response: unknown) => Promise<void>]> } }).mock;
    const rpcHandler = register.calls.find(([method]) => method === 'permission')?.[1];
    expect(rpcHandler).toBeDefined();
    await rpcHandler!({
      id: 'call-q3',
      approved: true,
      updatedInput: { answers: { 'Who should review this change?': ['Kirill'] } },
    });
    await pending;
    expect(updated).toEqual([{
      id: 'call-q3',
      changes: { status: 'answered', answers: { q0: ['Kirill'] } },
    }]);
  });

  it('scopes child questions away from the main transcript and cancels them when the child aborts', async () => {
    const { session } = createMockSession();
    const created: any[] = [];
    const updated: Array<{ id: string; changes: unknown }> = [];
    const handler = new HappyAgentPermissionHandler(session, {
      onQuestion: (question) => created.push(question),
      onQuestionUpdated: (id, changes) => updated.push({ id, changes }),
    });
    const pending = handler.requestPermission('call-child-q', 'AskUserQuestion', questionsInput, 'child-1');
    expect(created[0]).toMatchObject({ id: 'call-child-q', agentId: 'child-1' });
    expect(typeof created[0].createdAt).toBe('number');
    expect(handler.getPendingQuestions()).toEqual([]);
    expect(handler.getPendingQuestions('child-1')).toHaveLength(1);
    await expect(handler.answerQuestion('call-child-q', { q0: [] })).rejects.toThrow('requires an answer');
    await handler.cancelQuestionsForAgent('child-1');
    await expect(pending).resolves.toMatchObject({ decision: 'abort' });
    expect(handler.getPendingQuestions('child-1')).toEqual([]);
    expect(updated).toEqual([{ id: 'call-child-q', changes: { status: 'cancelled', answers: null } }]);
  });
});
