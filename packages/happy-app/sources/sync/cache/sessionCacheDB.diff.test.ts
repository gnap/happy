import { describe, expect, it } from 'vitest';
import { diffMessages } from './sessionCacheDB';

const m = (id: string, createdAt = 1) => ({ id, createdAt });
const encode = (messages: Array<{ id: string }>) => messages.map((message) => JSON.stringify(message));
const written = (messages: Array<{ id: string }>) => new Map(messages.map((message) => [message.id, JSON.stringify(message)]));

describe('diffMessages', () => {
    it('writes every message when the file holds nothing', () => {
        const messages = [m('a'), m('b')];
        const diff = diffMessages(new Map(), messages, encode(messages));

        expect(diff.inserts).toEqual(messages);
        expect(diff.insertJson).toEqual(encode(messages));
        expect([...diff.next.keys()]).toEqual(['a', 'b']);
    });

    it('writes nothing when the content is unchanged, even from a new object', () => {
        const messages = [m('a'), m('b')];
        const rebuilt = [m('a'), m('b')];

        expect(diffMessages(written(messages), rebuilt, encode(rebuilt)).inserts).toEqual([]);
    });

    it('writes only changed content and additions', () => {
        const previous = written([m('a'), m('b')]);
        const changed = m('a', 2);
        const unchanged = m('b');
        const added = m('c');
        const messages = [changed, unchanged, added];

        const diff = diffMessages(previous, messages, encode(messages));

        expect(diff.inserts).toEqual([changed, added]);
        expect(diff.insertJson).toEqual([JSON.stringify(changed), JSON.stringify(added)]);
    });

    it('carries the written signatures forward, so the next save diffs against this one', () => {
        const messages = [m('a')];
        const first = diffMessages(new Map(), messages, encode(messages));
        const second = diffMessages(first.next, messages, encode(messages));

        expect(second.inserts).toEqual([]);
    });
});
