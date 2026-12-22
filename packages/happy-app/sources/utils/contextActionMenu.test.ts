import { describe, expect, it } from 'vitest';
import {
    contextActionAnchor,
    contextActionMenuHeight,
    contextActionMenuLayout,
} from './contextActionMenu';

const item = (extra: Record<string, unknown> = {}) => ({
    id: 'a',
    label: 'Action',
    onSelect: () => {},
    ...extra,
});

describe('contextActionMenuLayout', () => {
    it('anchors below the pressed row and clamps to the viewport', () => {
        const layout = contextActionMenuLayout(
            { x: 560, y: 183, width: 880, height: 74 },
            { width: 1720, height: 1287 },
            120,
        );
        expect(layout).toEqual({ left: 560, top: 265, width: 280 });

        const right = contextActionMenuLayout(
            { x: 1600, y: 100, width: 100, height: 40 },
            { width: 1720, height: 1287 },
            120,
        );
        expect(right.left).toBe(1720 - 280 - 12);
    });

    it('flips above the row when there is no room below', () => {
        const layout = contextActionMenuLayout(
            { x: 100, y: 1150, width: 200, height: 50 },
            { width: 800, height: 1287 },
            200,
        );
        expect(layout.top).toBe(1150 - 200 - 8);
    });

    it('centers when the event carried no geometry', () => {
        expect(contextActionMenuLayout(undefined, { width: 800, height: 600 }, 176))
            .toEqual({ left: 260, top: 212, width: 280 });
    });
});

describe('contextActionMenuHeight', () => {
    it('counts icon rows, subtitles and separators', () => {
        expect(contextActionMenuHeight([item(), { separator: true }, item(), item({ subtitle: 'sub' })]))
            .toBe(12 + 48 + 18 + 48 + 64);
    });
});

describe('contextActionAnchor', () => {
    it('reads the element rectangle from a responder event', () => {
        const node = {
            getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 44 }),
        };
        expect(contextActionAnchor({ currentTarget: node })).toEqual({ x: 10, y: 20, width: 300, height: 44 });
    });

    it('falls back to pointer coordinates and otherwise returns undefined', () => {
        expect(contextActionAnchor({ nativeEvent: { pageX: 15, pageY: 25 } }))
            .toEqual({ x: 15, y: 25, width: 0, height: 0 });
        expect(contextActionAnchor({})).toBeUndefined();
    });
});
