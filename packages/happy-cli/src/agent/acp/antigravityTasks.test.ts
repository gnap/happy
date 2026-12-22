import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityBackgroundTasks, type AntigravityBackgroundTask } from './antigravityTasks';

describe('AntigravityBackgroundTasks', () => {
  let now = 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1000;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = () => {
    const published: AntigravityBackgroundTask[][] = [];
    const tracker = new AntigravityBackgroundTasks((tasks) => published.push(tasks), () => now);
    return { tracker, published };
  };

  const args = {
    CommandLine: 'sleep 8; echo BG_DONE',
    WaitMsBeforeAsync: 1000,
    NotificationTimeoutSeconds: 30,
    toolSummary: 'Background sleep echo test',
  };

  it('publishes a shell task only after the wait threshold passes', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', args, 'in_progress');
    expect(published).toEqual([]);

    now = 2500;
    vi.advanceTimersByTime(999);
    expect(published).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(published).toEqual([[
      {
        id: 'tool:call-1',
        type: 'shell',
        status: 'running',
        description: 'Background sleep echo test',
        command: 'sleep 8; echo BG_DONE',
        startedAt: 1000,
      },
    ]]);
  });

  it('does not count a call waiting for permission as running', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', args, 'in_progress');
    tracker.noteStatus('call-1', 'pending');
    vi.advanceTimersByTime(5000);
    expect(published).toEqual([]);

    now = 7000;
    tracker.noteStatus('call-1', 'in_progress');
    vi.advanceTimersByTime(1000);
    expect(published).toHaveLength(1);
    expect(published[0][0].startedAt).toBe(7000);
  });

  it('never publishes a command that finishes before the threshold', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', args, 'in_progress');
    vi.advanceTimersByTime(200);
    tracker.noteToolResult('call-1');
    vi.advanceTimersByTime(5000);
    expect(published).toEqual([]);
  });

  it('removes a published task when the tool call finishes', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', args, 'in_progress');
    vi.advanceTimersByTime(1000);
    expect(published).toHaveLength(1);

    now = 9000;
    tracker.noteToolResult('call-1');
    expect(published).toHaveLength(2);
    expect(published[1]).toEqual([]);
  });

  it('ignores non-command tool calls', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', { Prompt: 'hi' }, 'in_progress');
    vi.advanceTimersByTime(10_000);
    expect(published).toEqual([]);
  });

  it('clears published tasks and pending timers', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', args, 'in_progress');
    vi.advanceTimersByTime(1000);
    tracker.noteToolCall('call-2', args, 'in_progress');

    tracker.clear();
    expect(published.at(-1)).toEqual([]);
    vi.advanceTimersByTime(5000);
    expect(published).toHaveLength(2);
  });

  it('falls back to the command when no summary was given', () => {
    const { tracker, published } = setup();
    tracker.noteToolCall('call-1', { CommandLine: 'pnpm test', WaitMsBeforeAsync: 0 }, 'in_progress');
    expect(published).toEqual([[
      {
        id: 'tool:call-1',
        type: 'shell',
        status: 'running',
        description: 'pnpm test',
        command: 'pnpm test',
        startedAt: 1000,
      },
    ]]);
  });
});
