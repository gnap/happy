import { describe, expect, it } from 'vitest';
import { DIVIDER_GAP_MS, dividerKindFor, formatClock, formatMessageTime } from './messageDividers';

const at = (iso: string) => new Date(iso).getTime();
const now = at('2026-10-10T12:00:00');

describe('dividerKindFor', () => {
    it('always shows one at either end of the loaded window', () => {
        // No older neighbour means an edge: the top, where the conversation continues past what is
        // loaded, or the bottom, which is the time of the latest message.
        expect(dividerKindFor(at('2026-10-10T09:30:00'), null, now)).toBe('clock');
        expect(dividerKindFor(at('2026-08-01T09:30:00'), null, now)).toBe('date');
    });

    it('says nothing while a conversation is moving', () => {
        const previous = at('2026-10-10T09:30:00');
        expect(dividerKindFor(previous + 30_000, previous, now)).toBe('none');
        expect(dividerKindFor(previous + DIVIDER_GAP_MS - 1, previous, now)).toBe('none');
    });

    it('marks a pause long enough to be a new thought', () => {
        const previous = at('2026-10-10T09:30:00');
        expect(dividerKindFor(previous + DIVIDER_GAP_MS, previous, now)).toBe('clock');
    });

    it('marks a new day even when the two messages are a minute apart', () => {
        // 23:59 → 00:00 is one minute and a different day.
        expect(dividerKindFor(at('2026-10-10T00:00:30'), at('2026-10-09T23:59:30'), now)).toBe('clock');
    });

    it('names yesterday and dates older than that', () => {
        expect(dividerKindFor(at('2026-10-09T22:00:00'), at('2026-10-09T21:00:00'), now)).toBe('yesterday');
        expect(dividerKindFor(at('2026-10-01T09:00:00'), null, now)).toBe('date');
    });
});

describe('formatClock', () => {
    it('pads to a fixed width', () => {
        expect(formatClock(at('2026-10-10T09:05:00'))).toBe('09:05');
        expect(formatClock(at('2026-10-10T18:30:00'))).toBe('18:30');
    });
});

describe('formatMessageTime', () => {
    const today = new Date(2026, 9, 10, 12, 0).getTime();
    const local = (y: number, m: number, d: number, h: number, min: number) =>
        new Date(y, m, d, h, min).getTime();

    it('shows only the clock for today', () => {
        expect(formatMessageTime(local(2026, 9, 10, 9, 5), today)).toBe('09:05');
    });

    it('names yesterday rather than showing a bare clock', () => {
        expect(formatMessageTime(local(2026, 9, 9, 18, 30), today, 'Yesterday'))
            .toBe('Yesterday 18:30');
    });

    it('shows the locale date for older days and the year when it differs', () => {
        const older = local(2026, 7, 3, 9, 0);
        const date = new Date(older).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
        });
        expect(formatMessageTime(older, today)).toBe(`${date} 09:00`);

        const lastYear = local(2025, 7, 3, 9, 0);
        expect(formatMessageTime(lastYear, today)).toContain('2025');
    });
});
