import { describe, expect, it } from 'vitest';
import { hookRuntime, hookRuntimeCommand } from './hookRuntime';

describe('hookRuntime', () => {
    it('honours an explicit --js-runtime', () => {
        expect(hookRuntime('node', true)).toBe('node');
        expect(hookRuntime('bun', false)).toBe('bun');
    });

    it('otherwise uses the runtime already running Happy', () => {
        // Claude Code runs the hook with the session's PATH. On the Linux daemons that is a
        // bun-only machine, so a hardcoded `node` exited 127 on every Stop and SessionStart hook.
        expect(hookRuntime(undefined, true)).toBe('bun');
        expect(hookRuntime(undefined, false)).toBe('node');
    });
});

describe('hookRuntimeCommand', () => {
    it('uses the running runtime absolute executable so PATH does not matter', () => {
        expect(hookRuntimeCommand(undefined, { underBun: true, execPath: '/opt/homebrew/Cellar/bun/1.5.0/bin/bun' }))
            .toBe('/opt/homebrew/Cellar/bun/1.5.0/bin/bun');
        expect(hookRuntimeCommand('bun', { underBun: true, execPath: '/usr/local/bin/bun' }))
            .toBe('/usr/local/bin/bun');
        expect(hookRuntimeCommand(undefined, { underBun: false, execPath: '/usr/local/bin/node' }))
            .toBe('/usr/local/bin/node');
    });

    it('falls back to the name only when another runtime is requested explicitly', () => {
        expect(hookRuntimeCommand('node', { underBun: true, execPath: '/opt/homebrew/bin/bun' })).toBe('node');
        expect(hookRuntimeCommand('bun', { underBun: false, execPath: '/usr/bin/node' })).toBe('bun');
        expect(hookRuntimeCommand(undefined, { underBun: true, execPath: '' })).toBe('bun');
    });
});
