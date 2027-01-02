import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LifecycleLog, foldLifecycleSpecs } from './lifecycleLog';

const logAt = () => new LifecycleLog(join(mkdtempSync(join(tmpdir(), 'happy-lifecycle-')), 'lifecycle.jsonl'));

describe('LifecycleLog', () => {
    it('numbers entries from one, so a reader has a cursor to come back with', () => {
        const log = logAt();
        expect(log.revision()).toBe(0);
        expect(log.record({ op: 'created', tag: 'tag-1', directory: '/w', agent: 'claude' })).toMatchObject({ rev: 1, op: 'created', tag: 'tag-1' });
        expect(log.record({ op: 'deleted', tag: 'tag-1' })).toMatchObject({ rev: 2, op: 'deleted' });
        expect(log.revision()).toBe(2);
    });

    it('hands a reader only what it has not applied', () => {
        // The cursor is the reader's own: how far the log has been replayed is per channel, and this
        // is what lets one be at the newest entry while another is still catching up.
        const log = logAt();
        log.record({ op: 'created', tag: 'a' });
        log.record({ op: 'created', tag: 'b' });
        log.record({ op: 'deleted', tag: 'a' });

        const tags = (from: number) => log.entriesSince(from).map((entry) => (entry.op === 'reachable' ? 'reachable' : entry.tag));
        expect(tags(0)).toEqual(['a', 'b', 'a']);
        expect(tags(2)).toEqual(['a']);
        expect(log.entriesSince(3)).toEqual([]);
    });

    it('records the server id beside the tag once there is one', () => {
        // The tag is what a session has from the moment it is spawned; the id only arrives once the
        // server has answered — which is the stretch this log exists for.
        const log = logAt();
        expect(log.record({ op: 'created', tag: 'tag-1' }).sessionId).toBeUndefined();
        expect(log.record({ op: 'created', tag: 'tag-2', sessionId: 'cmt123' }).sessionId).toBe('cmt123');
    });

    it('records the lineage uid beside the names, and reads it back unchanged', () => {
        // Additive: the tag and id still key the entry, and a reader that ignores the uid replays
        // exactly the log it did before.
        const log = logAt();
        log.record({ op: 'created', tag: 'tag-1', sessionUid: 'uid-1', sessionId: 'cmt123' });
        log.record({ op: 'deleted', tag: 'tag-1', sessionUid: 'uid-1', sessionId: 'cmt123' });

        expect(log.read()).toMatchObject([
            { rev: 1, op: 'created', tag: 'tag-1', sessionUid: 'uid-1', sessionId: 'cmt123' },
            { rev: 2, op: 'deleted', tag: 'tag-1', sessionUid: 'uid-1', sessionId: 'cmt123' },
        ]);
    });

    it('reads an entry written before the uid existed as a fact with no uid', () => {
        // The compatibility direction that matters: an old line has no field, and absence simply
        // means a reader keys the entry by the names it does have.
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        writeFileSync(file, '{"rev":1,"at":1,"op":"created","tag":"tag-1"}\n', 'utf8');

        const [entry] = new LifecycleLog(file).read();
        expect(entry).toMatchObject({ rev: 1, op: 'created', tag: 'tag-1' });
        expect(entry).not.toHaveProperty('sessionUid');
    });

    it('records a deletion by session id alone, for a row this machine no longer holds', () => {
        // The App may be deleting a session the daemon's snapshot lost — the catalog was cleaned,
        // or the row was only ever on the server. The delete still has to reach the server, and the
        // id is what the server addresses; the tag is only how older readers name the row.
        const log = logAt();
        expect(log.record({ op: 'deleted', sessionId: 'cmt123' })).toMatchObject({
            rev: 1,
            op: 'deleted',
            sessionId: 'cmt123',
        });
        expect(log.read()[0]).toEqual({ rev: 1, at: expect.any(Number), op: 'deleted', sessionId: 'cmt123' });
    });

    it('reads a deletion with no name at all as a torn line, not as a fact', () => {
        // Neither address is a statement anyone could act on, so a line carrying neither is not
        // something this version wrote.
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        writeFileSync(file, '{"rev":1,"at":1,"op":"deleted"}\n', 'utf8');
        expect(new LifecycleLog(file).read()).toEqual([]);
    });

    it('drops a torn tail rather than failing the read, and stops there', () => {
        // The only way this file grows is an append, so a line that does not parse is a crash
        // mid-write. Skipping it would silently reorder whatever followed.
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        const log = new LifecycleLog(file);
        log.record({ op: 'created', tag: 'a' });
        appendFileSync(file, '{"rev":2,"op":"crea', 'utf8');

        expect(log.read().map((entry) => entry.rev)).toEqual([1]);
        expect(log.revision()).toBe(1);
    });

    it('keeps what it has across a restart, which is the point of writing it down', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'happy-lifecycle-')), 'lifecycle.jsonl');
        new LifecycleLog(file).record({ op: 'created', tag: 'a' });
        new LifecycleLog(file).record({ op: 'deleted', tag: 'a' });

        const reopened = new LifecycleLog(file);
        expect(reopened.revision()).toBe(2);
        expect(reopened.read().map((entry) => entry.op)).toEqual(['created', 'deleted']);
    });

    it('reads an empty or absent log as nothing at all', () => {
        const log = logAt();
        expect(log.read()).toEqual([]);
        expect(log.entriesSince(7)).toEqual([]);
        writeFileSync(`${log['file']}`, '\n\n', 'utf8');
        expect(log.read()).toEqual([]);
    });

    it('records where the machine can be reached as a fact of the same log', () => {
        // Same log, same revisions, same cursor: an address is a statement about this machine, and
        // every channel that replays the log gets it without a mechanism of its own.
        const log = logAt();
        log.record({ op: 'created', tag: 'a' });
        const reachable = log.recordReachable([{ t: 'lan', addr: '192.168.1.5', port: 55673 }]);

        expect(reachable).toMatchObject({ rev: 2, op: 'reachable' });
        expect(reachable.endpoints).toEqual([{ t: 'lan', addr: '192.168.1.5', port: 55673 }]);
        // A later entry supersedes it — the set is the whole truth, not a delta — so the reader that
        // applies the newest one has it right without needing the earlier one.
        const moved = log.recordReachable([{ t: 'lan', addr: '192.168.1.99', port: 55673 }]);
        expect(moved.rev).toBe(3);
        expect(log.entriesSince(2).map((entry) => entry.op)).toEqual(['reachable']);
    });

    it('takes a copied endpoint list, so a caller cannot rewrite an entry after the fact', () => {
        const log = logAt();
        const endpoints: { t: 'lan'; addr: string; port: number }[] = [{ t: 'lan', addr: '10.0.0.2', port: 1 }];
        const entry = log.recordReachable(endpoints);
        endpoints.push({ t: 'lan', addr: '10.0.0.3', port: 1 });
        expect(entry.endpoints).toHaveLength(1);
    });

    it('reads an entry whose shape does not match its op as a torn line, not as a fact', () => {
        // A `reachable` line with no endpoints, or a session line with no tag, is not something this
        // version wrote — and a reader that guessed would apply half an entry.
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        writeFileSync(file, '{"rev":1,"at":1,"op":"reachable"}\n{"rev":2,"at":2,"op":"created"}\n', 'utf8');
        expect(new LifecycleLog(file).read()).toEqual([]);
    });

    it('states the desired lifecycle and generation on the fact itself', () => {
        // The spec is not a second file or a second op: it is fields of the entry that already
        // carries the effect, so the append is the whole transaction. An older reader ignores the
        // fields; a reader that knows them can tell which want the machine is working on.
        const log = logAt();
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 0 });
        log.record({ op: 'deleted', tag: 'a', sessionId: 's1', lifecycle: 'archived', generation: 3 });

        expect(log.read()).toMatchObject([
            { op: 'created', tag: 'a', lifecycle: 'running', generation: 0 },
            { op: 'deleted', tag: 'a', lifecycle: 'archived', generation: 3 },
        ]);
    });

    it('folds the newest want per session, with old entries read as what they meant', () => {
        // A log written before the spec existed still answers the question: a creation wanted the
        // session running, a deletion wanted it archived. A later want supersedes an earlier one.
        const log = logAt();
        log.record({ op: 'created', tag: 'a' });
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 2 });
        log.record({ op: 'created', tag: 'b', sessionId: 's2' });

        const specs = foldLifecycleSpecs(log.read());
        expect(specs.get('a')).toMatchObject({ lifecycle: 'running', generation: 2, sessionId: 's1' });
        expect(specs.get('b')).toMatchObject({ lifecycle: 'running', generation: 0, sessionId: 's2' });
    });

    it('folds a deletion into an archived spec, keyed by id when that is the only name', () => {
        // A session this machine no longer holds is still a spec target: the id is what the log
        // has, and saying it should be archived is the whole point of the entry.
        const log = logAt();
        log.record({ op: 'deleted', sessionId: 'cmt123', lifecycle: 'archived', generation: 1 });

        expect(foldLifecycleSpecs(log.read()).get('cmt123')).toMatchObject({
            lifecycle: 'archived',
            generation: 1,
            sessionId: 'cmt123',
        });
    });

    it('folds an id-only deletion onto the tag that names the same lineage', () => {
        // The App can know a session by its server id after this machine's catalog lost the tag
        // pairing. The creation still carries both, so folding the two separately would leave a
        // `running` spec beside the `archived` one for the same session.
        const log = logAt();
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 2 });
        log.record({ op: 'deleted', sessionId: 's1', lifecycle: 'archived', generation: 3 });

        const specs = foldLifecycleSpecs(log.read());
        expect(specs.size).toBe(1);
        expect(specs.get('a')).toMatchObject({
            lifecycle: 'archived',
            generation: 3,
            tag: 'a',
            sessionId: 's1',
        });
    });

    it('lets a later creation override an earlier id-only deletion', () => {
        const log = logAt();
        log.record({ op: 'deleted', sessionId: 's1', lifecycle: 'archived', generation: 3 });
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 4 });

        const specs = foldLifecycleSpecs(log.read());
        expect(specs.size).toBe(1);
        expect(specs.get('a')).toMatchObject({ lifecycle: 'running', generation: 4 });
    });

    it('reads a lifecycle that contradicts its op as a torn line, not as a fact', () => {
        // `deleted` is an effect; it cannot ride on a `created` line.
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        writeFileSync(file, '{"rev":1,"at":1,"op":"created","tag":"a","lifecycle":"deleted"}\n', 'utf8');
        expect(new LifecycleLog(file).read()).toEqual([]);
    });

    it('reads an archive as a created entry that wants the session away', () => {
        // The archive is a spec with no effect: the row and the server record stay, so it is a
        // `created` statement rather than a tombstone.
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        writeFileSync(file, '{"rev":1,"at":1,"op":"created","tag":"a","lifecycle":"archived","generation":2}\n', 'utf8');

        const log = new LifecycleLog(file);
        expect(log.read()).toHaveLength(1);
        expect(foldLifecycleSpecs(log.read()).get('a')).toMatchObject({
            lifecycle: 'archived',
            generation: 2,
        });
    });

    it('writes one line per fact, so a reader never has to parse a document', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'happy-lifecycle-')), 'lifecycle.jsonl');
        const log = new LifecycleLog(file);
        log.record({ op: 'created', tag: 'a' });
        log.record({ op: 'deleted', tag: 'a' });

        const lines = readFileSync(file, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines.every((line) => JSON.parse(line).rev >= 1)).toBe(true);
    });

    it('carries the desktop requirement as desired state, preserving it when a later entry is silent', () => {
        // A restart into the desktop must survive the next fact written about the same session
        // (registration, archive, etc.): the log is what the reconciler replays after a crash.
        const log = logAt();
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 1, requiresDesktop: true });
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 2 });

        expect(foldLifecycleSpecs(log.read()).get('a')).toMatchObject({
            lifecycle: 'running',
            generation: 2,
            requiresDesktop: true,
        });
    });

    it('lets an explicit false move the session back out of the desktop', () => {
        const log = logAt();
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 1, requiresDesktop: true });
        log.record({ op: 'created', tag: 'a', sessionId: 's1', lifecycle: 'running', generation: 2, requiresDesktop: false });

        expect(foldLifecycleSpecs(log.read()).get('a')?.requiresDesktop).toBe(false);
    });

    it('reads an entry whose desktop requirement is not a boolean as torn', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-lifecycle-'));
        const file = join(dir, 'lifecycle.jsonl');
        writeFileSync(file, '{"rev":1,"at":1,"op":"created","tag":"a","requiresDesktop":"yes"}\n', 'utf8');
        expect(new LifecycleLog(file).read()).toEqual([]);
    });
});
