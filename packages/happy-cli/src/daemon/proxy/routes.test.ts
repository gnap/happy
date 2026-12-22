import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIRST_NAMED_ROUTE_PORT, loadLocalRoutes, reconcileLocalRoutes } from './routes';

function fileWith(content: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'happy-routes-'));
    const path = join(dir, 'proxy-routes.json');
    writeFileSync(path, JSON.stringify(content));
    return path;
}

describe('loadLocalRoutes', () => {
    it('reads a bare port as "everything through this route"', () => {
        expect(loadLocalRoutes(fileWith({ personal: 57315 })))
            .toEqual([{ name: 'personal', port: 57315 }]);
    });

    it('reads a scope, which is what keeps research traffic off the hop', () => {
        expect(loadLocalRoutes(fileWith({
            'Luo Yang Anthropic': { port: 57316, only: ['api.anthropic.com', 'api.deepseek.com'] },
        }))).toEqual([{
            name: 'Luo Yang Anthropic',
            port: 57316,
            only: ['api.anthropic.com', 'api.deepseek.com'],
        }]);
    });

    it('skips entries it cannot use without failing the others', () => {
        const routes = loadLocalRoutes(fileWith({
            good: 57315,
            badPort: 'not-a-port',
            badOnly: { port: 57317, only: 'api.test' },
            duplicate: 57315,
        }));
        expect(routes).toEqual([{ name: 'good', port: 57315 }]);
    });

    it('treats a missing file as no routes', () => {
        expect(loadLocalRoutes(join(tmpdir(), 'does-not-exist-happy-routes.json'))).toEqual([]);
    });
});

describe('reconcileLocalRoutes', () => {
    it('preserves existing ports and scopes while adding new relay routes', () => {
        const path = fileWith({
            'Luo Yang Anthropic': { port: 57316, only: ['api.anthropic.com'] },
            dropped: 57319,
        });
        const result = reconcileLocalRoutes(path, ['vendor 6', 'Luo Yang Anthropic', 'Relay Direct']);
        expect(result.changed).toBe(true);
        expect(result.routes).toEqual([
            { name: 'vendor 6', port: FIRST_NAMED_ROUTE_PORT + 1 },
            { name: 'Luo Yang Anthropic', port: 57316, only: ['api.anthropic.com'] },
            { name: 'Relay Direct', port: FIRST_NAMED_ROUTE_PORT + 2 },
        ]);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
            'vendor 6': FIRST_NAMED_ROUTE_PORT + 1,
            'Luo Yang Anthropic': { port: 57316, only: ['api.anthropic.com'] },
            'Relay Direct': FIRST_NAMED_ROUTE_PORT + 2,
        });
    });

    it('is a no-op when the offered names already match the file', () => {
        const path = fileWith({ personal: 57315 });
        expect(reconcileLocalRoutes(path, ['personal'])).toEqual({
            routes: [{ name: 'personal', port: 57315 }],
            changed: false,
        });
        expect(reconcileLocalRoutes(path, ['personal', 'second']).routes[1])
            .toEqual({ name: 'second', port: FIRST_NAMED_ROUTE_PORT });
    });

    it('removes routes the relay no longer offers', () => {
        const path = fileWith({ a: 57316, b: 57317 });
        const result = reconcileLocalRoutes(path, ['b']);
        expect(result).toEqual({
            routes: [{ name: 'b', port: 57317 }],
            changed: true,
        });
        expect(loadLocalRoutes(path)).toEqual([{ name: 'b', port: 57317 }]);
    });
});
