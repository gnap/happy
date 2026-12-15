import { describe, expect, it } from 'vitest';
import type { SessionListViewItem } from '@/sync/storage';
import type { Metadata, Session } from '@/sync/storageTypes';
import {
    buildProjectGroups,
    checkoutHeaderTitle,
    collectProjectChats,
    findProjectCheckout,
    foldSidebarSessions,
    nextCheckoutTabAfterArchive,
} from './projectHomeList';
import { getRepoPath, getWorktreeName, isWorktreePath } from './worktreePaths';

function makeSession(id: string, metadata: Partial<Metadata>, extra: Partial<Session> = {}): Session {
    const createdAt = extra.createdAt ?? 100;
    return {
        id,
        seq: 1,
        createdAt,
        updatedAt: createdAt,
        active: false,
        activeAt: createdAt,
        metadata: {
            path: '/tmp/repo',
            host: 'dev',
            machineId: 'm1',
            projectPath: '/tmp/repo',
            homeDir: '/tmp',
            ...metadata,
        } as Metadata,
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 0,
        ...extra,
    };
}

function sessionItem(session: Session, online = false): SessionListViewItem {
    return { type: 'session', session, online };
}

describe('worktreePaths', () => {
    it('recognises Happy worktrees and recovers their repo and name', () => {
        const path = '/Users/me/repo/.dev/worktree/feature-x';
        expect(isWorktreePath(path)).toBe(true);
        expect(getRepoPath(path)).toBe('/Users/me/repo');
        expect(getWorktreeName(path)).toBe('feature-x');
    });

    it('leaves ordinary checkouts alone', () => {
        const path = '/Users/me/repo';
        expect(isWorktreePath(path)).toBe(false);
        expect(getRepoPath(path)).toBe(path);
        expect(getWorktreeName(path)).toBeNull();
    });
});

describe('buildProjectGroups', () => {
    it('folds chats of one checkout into a checkout, ordered oldest first for tabs', () => {
        const newer = makeSession('new', { lastTurnEndAt: 300 }, { createdAt: 300 });
        const older = makeSession('old', { lastTurnEndAt: 100 }, { createdAt: 100 });
        const data: SessionListViewItem[] = [sessionItem(newer), sessionItem(older)];
        const groups = buildProjectGroups(collectProjectChats(data));
        expect(groups).toHaveLength(1);
        const checkout = groups[0].checkouts[0];
        expect(checkout.workspaceId).toBe('');
        expect(checkout.tabs.map((chat) => chat.session.id)).toEqual(['old', 'new']);
        // Tapping the checkout opens the most recently active chat.
        expect(checkout.session.session.id).toBe('new');
    });

    it('nests worktrees under their repository, primary checkout first', () => {
        const main = makeSession('main', { isWorktree: false });
        const worktree = makeSession('wt', {
            path: '/tmp/repo/.dev/worktree/feature',
            isWorktree: true,
            branchName: 'feature',
        });
        const groups = buildProjectGroups(collectProjectChats([sessionItem(worktree), sessionItem(main)]));
        expect(groups).toHaveLength(1);
        expect(groups[0].checkouts.map((checkout) => checkout.workspaceId))
            .toEqual(['', '/tmp/repo/.dev/worktree/feature']);
        expect(groups[0].checkouts[1].workspaceName).toBe('feature');
    });

    it('prefers a live chat when choosing what a checkout opens', () => {
        const offlineRecent = makeSession('offline', { lastTurnEndAt: 500 }, { createdAt: 100 });
        const onlineOlder = makeSession('online', { lastTurnEndAt: 100 }, { createdAt: 200 });
        const groups = buildProjectGroups(collectProjectChats([
            sessionItem(offlineRecent, false),
            sessionItem(onlineOlder, true),
        ]));
        expect(groups[0].checkouts[0].session.session.id).toBe('online');
    });

    it('uses Happy Agent project and workspace identities when published', () => {
        const own = makeSession('own', {
            path: '/tmp/agent-project',
            projectPath: undefined,
            project: { id: 'proj-1', kind: 'regular', name: 'Agent Project' },
        });
        const workspace = makeSession('ws', {
            path: '/tmp/agent-project-ws',
            projectPath: undefined,
            project: { id: 'proj-1', kind: 'regular', name: 'Agent Project' },
            workspace: { id: 'ws-1', name: 'Fix login' },
        });
        const other = makeSession('other', {
            path: '/tmp/other',
            projectPath: undefined,
            project: { id: 'proj-2', kind: 'regular', name: 'Other' },
        });
        const groups = buildProjectGroups(collectProjectChats([
            sessionItem(own),
            sessionItem(workspace),
            sessionItem(other),
        ]));
        expect(groups.map((group) => group.name)).toEqual(['Agent Project', 'Other']);
        const agent = groups[0];
        expect(agent.checkouts).toHaveLength(2);
        expect(agent.checkouts[0].workspaceId).toBe('');
        expect(agent.checkouts[1].workspaceId).toBe('ws-1');
        expect(agent.checkouts[1].workspaceName).toBe('Fix login');
    });

    it('treats sessions in the active carousel as reachable', () => {
        const session = makeSession('active', { path: '/tmp/happy-dev-session', projectPath: undefined });
        const groups = buildProjectGroups(collectProjectChats([
            { type: 'active-sessions', sessions: [session] },
        ]));
        expect(groups).toHaveLength(1);
        expect(groups[0].checkouts[0].online).toBe(true);
        expect(groups[0].checkouts[0].session.session.id).toBe('active');
        expect(groups[0].checkouts[0].tabs).toHaveLength(1);
    });
});

describe('foldSidebarSessions', () => {
    const row = (session: Session, extra: { online?: boolean; selected?: boolean } = {}) => ({
        type: 'session' as const,
        session,
        ...extra,
    });

    it('folds chats of one checkout to its best row and keeps other checkouts', () => {
        const newer = makeSession('new', { lastTurnEndAt: 300 }, { createdAt: 300 });
        const older = makeSession('old', { lastTurnEndAt: 100 }, { createdAt: 100 });
        const worktree = makeSession('wt', {
            path: '/tmp/repo/.dev/worktree/feature',
            isWorktree: true,
            branchName: 'feature',
        });
        const folded = foldSidebarSessions([
            row(newer),
            row(older),
            row(worktree),
        ]);
        expect(folded.map((item) => item.session.id)).toEqual(['new', 'wt']);
    });

    it('prefers a reachable chat and keeps the row selected for any open sibling', () => {
        const offlineRecent = makeSession('offline', { lastTurnEndAt: 500 }, { createdAt: 100 });
        const onlineOlder = makeSession('online', { lastTurnEndAt: 100 }, { createdAt: 200 });
        const folded = foldSidebarSessions([
            row(offlineRecent, { online: false, selected: true }),
            row(onlineOlder, { online: true, selected: false }),
        ]);
        expect(folded).toHaveLength(1);
        expect(folded[0].session.id).toBe('online');
        expect(folded[0].selected).toBe(true);
    });

    it('never folds the same path across different hosts', () => {
        const mac = makeSession('mac', { machineId: 'm1' });
        const linux = makeSession('linux', { machineId: 'm2' });
        const folded = foldSidebarSessions([row(mac), row(linux)]);
        expect(folded.map((item) => item.session.id)).toEqual(['mac', 'linux']);
    });

    it('folds Happy Agent sessions by project and workspace identity', () => {
        const ownA = makeSession('own-a', {
            path: '/tmp/agent-project',
            projectPath: undefined,
            project: { id: 'proj-1', kind: 'regular', name: 'Agent Project' },
        });
        const ownB = makeSession('own-b', {
            path: '/tmp/agent-project',
            projectPath: undefined,
            project: { id: 'proj-1', kind: 'regular', name: 'Agent Project' },
        });
        const workspaceA = makeSession('ws-a', {
            path: '/tmp/agent-project-ws',
            projectPath: undefined,
            project: { id: 'proj-1', kind: 'regular', name: 'Agent Project' },
            workspace: { id: 'ws-1', name: 'Fix login' },
        });
        const workspaceB = makeSession('ws-b', {
            path: '/tmp/agent-project-ws',
            projectPath: undefined,
            project: { id: 'proj-1', kind: 'regular', name: 'Agent Project' },
            workspace: { id: 'ws-1', name: 'Fix login' },
        });
        const folded = foldSidebarSessions([row(ownA), row(ownB), row(workspaceA), row(workspaceB)]);
        expect(folded.map((item) => item.session.id)).toEqual(['own-a', 'ws-a']);
    });
});

describe('checkoutHeaderTitle', () => {
    it('prefers the worktree/workspace name over the branch and the project', () => {
        expect(checkoutHeaderTitle(
            { workspaceName: 'feature-x', projectName: 'happy' },
            { gitBranch: 'main' } as Metadata,
            { branch: 'other' },
        )).toBe('feature-x');
    });

    it('uses the branch the chat runs on for a project checkout', () => {
        expect(checkoutHeaderTitle(
            { workspaceName: null, projectName: 'happy' },
            { branchName: 'main' } as Metadata,
            { branch: 'main-live' },
        )).toBe('main-live');
        expect(checkoutHeaderTitle(
            { workspaceName: null, projectName: 'happy' },
            { branchName: 'main' } as Metadata,
            null,
        )).toBe('main');
        expect(checkoutHeaderTitle(
            { workspaceName: null, projectName: 'happy' },
            { gitBranch: 'release' } as Metadata,
            null,
        )).toBe('release');
    });

    it('falls back to the project name and ignores blank names', () => {
        expect(checkoutHeaderTitle(
            { workspaceName: '   ', projectName: 'happy' },
            { workspace: { id: 'ws', name: 'Desk' } } as Metadata,
            null,
        )).toBe('Desk');
        expect(checkoutHeaderTitle(
            { workspaceName: null, projectName: 'happy' },
            { branchName: ' ' } as Metadata,
            { branch: '' },
        )).toBe('happy');
    });
});

describe('nextCheckoutTabAfterArchive', () => {
    const chats = ['a', 'b', 'c'].map((id) => ({
        session: makeSession(id, {}),
        online: false,
    }));

    it('opens the next chat to the right, or the previous one when archiving the last', () => {
        expect(nextCheckoutTabAfterArchive(chats, 'b')?.session.id).toBe('c');
        expect(nextCheckoutTabAfterArchive(chats, 'c')?.session.id).toBe('b');
        expect(nextCheckoutTabAfterArchive(chats, 'a')?.session.id).toBe('b');
    });

    it('returns null when the archived chat was the only tab or is unknown', () => {
        expect(nextCheckoutTabAfterArchive([chats[0]], 'a')).toBeNull();
        expect(nextCheckoutTabAfterArchive(chats, 'missing')).toBeNull();
    });
});

describe('findProjectCheckout', () => {
    it('returns the checkout and all sibling chats for a session', () => {
        const first = makeSession('first', {}, { createdAt: 100 });
        const second = makeSession('second', {}, { createdAt: 200 });
        const data = [sessionItem(first), sessionItem(second)];
        const found = findProjectCheckout(data, 'second');
        expect(found).not.toBeNull();
        expect(found!.checkout.tabs.map((chat) => chat.session.id)).toEqual(['first', 'second']);
        expect(found!.project.checkouts).toHaveLength(1);
        expect(findProjectCheckout(data, 'missing')).toBeNull();
    });
});
