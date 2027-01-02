import { describe, expect, it } from 'vitest';
import { directoryRows } from './directory';
import type { LanSessionSummary } from '../lanServer';

const full = (overrides: Partial<LanSessionSummary> = {}): LanSessionSummary => ({
  happySessionId: 'session-1',
  tag: 'tag-1',
  directory: '/home/user/project',
  agent: 'claude',
  startedBy: 'daemon',
  isAlive: true,
  lastHeartbeat: 1_000,
  metadataVersion: 7,
  metadata: 'ciphertext-that-the-directory-never-carries',
  dataEncryptionKey: 'wrapped-key',
  agentStateVersion: 9,
  agentState: 'agent-state-blob',
  createdAt: 900,
  updatedAt: 950,
  ...overrides,
});

describe('directoryRows', () => {
  it('carries only what the relay serves', () => {
    expect(directoryRows([full()])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', isAlive: true },
    ]);
  });

  it('carries the desktop requirement and its live availability', () => {
    expect(directoryRows([full({ desktop: { required: true, available: false } })])).toEqual([
      {
        happySessionId: 'session-1',
        tag: 'tag-1',
        isAlive: true,
        desktop: { required: true, available: false },
      },
    ]);
  });

  it('keeps origin when the row is an import of the server record', () => {
    expect(directoryRows([full({ origin: 'server' })])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', isAlive: true, origin: 'server' },
    ]);
  });

  it('carries the lineage uid, so a reader can keep a conversation together across ids', () => {
    expect(directoryRows([full({ sessionUid: 'uid-1' })])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', sessionUid: 'uid-1', isAlive: true },
    ]);
  });

  it('leaves the uid off when the machine has none, unchanged from an older daemon', () => {
    expect(directoryRows([full()])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', isAlive: true },
    ]);
  });

  it('keeps a session the server has not named yet, addressed by its tag', () => {
    expect(directoryRows([full({ happySessionId: undefined })])).toEqual([
      { tag: 'tag-1', isAlive: true },
    ]);
  });

  it('drops a row with neither name, which no client could ask for', () => {
    expect(directoryRows([full({ happySessionId: undefined, tag: undefined })])).toEqual([]);
  });

  it('is unchanged when only the heartbeat moved, so the publisher stays quiet', () => {
    expect(JSON.stringify(directoryRows([full({ lastHeartbeat: 1_000 })])))
      .toBe(JSON.stringify(directoryRows([full({ lastHeartbeat: 2_000 })])));
  });

  it('reports liveness as a boolean, whatever the roster said', () => {
    expect(directoryRows([full({ isAlive: false })])[0].isAlive).toBe(false);
  });
});

describe('directoryRows: the machine projection', () => {
  it('carries phase and generation so a row can be drawn without asking the machine', () => {
    expect(directoryRows([full({
      isAlive: false,
      phase: 'Scheduling',
      generation: 2,
      observedGeneration: 1,
      observedAt: 1_500,
      reason: 'spawn-pending',
    })])).toEqual([
      {
        happySessionId: 'session-1',
        tag: 'tag-1',
        isAlive: false,
        phase: 'Scheduling',
        generation: 2,
        observedGeneration: 1,
        reason: 'spawn-pending',
      },
    ]);
  });

  it('omits the observation timestamp, which moves even while the row says nothing new', () => {
    const first = directoryRows([full({ phase: 'Running', generation: 2, observedGeneration: 2, observedAt: 1_000 })]);
    const second = directoryRows([full({ phase: 'Running', generation: 2, observedGeneration: 2, observedAt: 2_000 })]);
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).not.toContain('observedAt');
  });

  it('leaves the projection off a row that has none, so an older daemon publishes as before', () => {
    expect(directoryRows([full()])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', isAlive: true },
    ]);
  });
});

describe('directoryRows: restartingSince', () => {
  it('carries when the machine is restarting the session, so a reader can tell it from a crash', () => {
    expect(directoryRows([full({ isAlive: false, restartingSince: 1_234 })])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', isAlive: false, restartingSince: 1_234 },
    ]);
  });

  it('is absent when nothing is restarting, so the publisher stays quiet while idle', () => {
    expect(directoryRows([full()])).toEqual([
      { happySessionId: 'session-1', tag: 'tag-1', isAlive: true },
    ]);
  });
});
