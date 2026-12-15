import type { SessionListViewItem } from '@/sync/storage';
import type { GitStatus, Metadata, Session } from '@/sync/storageTypes';
import { isSessionArchived } from '@/sync/sessionArchive';
import { sessionActivityAt } from '@/sync/sessionActivity';
import { hasLiveBackgroundWork, hasLiveRigActivity } from '@/utils/activityTasks';
import { hasPendingRigCommunications } from '@/sync/rigCommunications';
import { isThinkingFresh } from '@/utils/sessionThinking';
import { getRepoPath, getWorktreeName, isWorktreePath } from '@/utils/worktreePaths';

/** One chat in a checkout: the session and whether a channel currently reaches it. */
export interface ProjectChat {
    session: Session;
    online: boolean;
}

/** One physical directory: a project's own checkout, or one of its worktrees. */
export interface ProjectCheckout {
    /** Empty for the project's own checkout. */
    workspaceId: string;
    /** Null for the project's own checkout, which goes by its branch instead. */
    workspaceName: string | null;
    projectId: string;
    projectName: string;
    projectDisplayPath: string;
    machineId: string | null;
    machineKey: string | null;
    /** What a tap opens: the chat most worth opening (live first, then recent). */
    session: ProjectChat;
    /** Every chat in the checkout, oldest first, for the tab strip. */
    tabs: ProjectChat[];
    online: boolean;
    working: boolean;
    blocked: boolean;
}

export interface ProjectGroup {
    id: string;
    name: string;
    displayPath: string;
    machineId: string | null;
    machineKey: string | null;
    /** Primary checkout first, then worktrees newest first. */
    checkouts: ProjectCheckout[];
}

export function worktreePlaceId(projectId: string, workspaceId: string): string {
    return `${projectId}|${workspaceId}`;
}

interface SessionProjectIdentity {
    projectId: string;
    projectName: string;
    projectDisplayPath: string;
    machineId: string | null;
    machineKey: string | null;
    workspaceId: string;
    workspaceName: string | null;
}

function nonEmpty(value: string | undefined | null): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

function formatDisplayPath(path: string, homeDir: string | undefined): string {
    if (!homeDir) return path;
    const normalizedHome = homeDir.replace(/[\\/]+$/, '');
    if (path === normalizedHome) return '~';
    if (path.startsWith(`${normalizedHome}/`) || path.startsWith(`${normalizedHome}\\`)) {
        return `~${path.slice(normalizedHome.length)}`;
    }
    return path;
}

function pathProjectName(path: string, homeDir: string | undefined): string {
    const normalizedPath = path.replace(/[\\/]+$/, '');
    const normalizedHome = homeDir?.replace(/[\\/]+$/, '');
    if (!normalizedPath || normalizedPath === '~' || normalizedPath === normalizedHome) {
        return 'Home';
    }
    return normalizedPath.split(/[\\/]/).filter(Boolean).at(-1) ?? normalizedPath;
}

function machineKeyOf(metadata: Metadata | null | undefined): string | null {
    const machineId = nonEmpty(metadata?.machineId);
    if (machineId) return `machine:${machineId}`;
    const host = nonEmpty(metadata?.host);
    return host ? `host:${host}` : null;
}

function projectIdentityOf(session: Session): SessionProjectIdentity {
    const metadata = session.metadata;
    const machineId = nonEmpty(metadata?.machineId) ?? null;
    const machineKey = machineKeyOf(metadata);
    const homeDir = metadata?.homeDir;
    const sessionPath = nonEmpty(metadata?.path) ?? '';

    const rigProject = metadata?.project;
    if (rigProject?.id) {
        const workspace = metadata?.workspace;
        const projectName = nonEmpty(rigProject.name) ?? pathProjectName(sessionPath, homeDir);
        return {
            projectId: `rig:${rigProject.id}`,
            projectName,
            projectDisplayPath: sessionPath ? formatDisplayPath(sessionPath, homeDir) : projectName,
            machineId,
            machineKey,
            workspaceId: nonEmpty(workspace?.id) ?? '',
            workspaceName: nonEmpty(workspace?.name) ?? null,
        };
    }

    const explicitProjectPath = nonEmpty(metadata?.projectPath);
    const pathIsWorktree = isWorktreePath(sessionPath);
    const projectPath = explicitProjectPath ?? (pathIsWorktree ? getRepoPath(sessionPath) : sessionPath);
    const worktree = metadata?.isWorktree === true || pathIsWorktree;
    const displayPath = projectPath ? formatDisplayPath(projectPath, homeDir) : '';

    return {
        projectId: `happy:${JSON.stringify([machineKey, projectPath])}`,
        projectName: projectPath ? pathProjectName(projectPath, homeDir) : 'Home',
        projectDisplayPath: displayPath,
        machineId,
        machineKey,
        workspaceId: worktree ? sessionPath || nonEmpty(metadata?.branchName) || 'worktree' : '',
        workspaceName: worktree
            ? getWorktreeName(sessionPath)
                ?? nonEmpty(metadata?.branchName)
                ?? nonEmpty(metadata?.worktreeBranch)
                ?? pathProjectName(sessionPath, homeDir)
            : null,
    };
}

function checkoutKeyOfSession(session: Session): string {
    const identity = projectIdentityOf(session);
    return `${identity.machineKey ?? ''}\u0000${identity.projectId}\u0000${identity.workspaceId}`;
}

function tabOrder(chats: readonly ProjectChat[]): ProjectChat[] {
    return [...chats].sort((a, b) => (
        a.session.createdAt - b.session.createdAt
        || a.session.id.localeCompare(b.session.id)
    ));
}

/** What a tap opens: a reachable chat first, then the most recently active. */
function openOrder(chats: readonly ProjectChat[]): ProjectChat[] {
    return [...chats].sort((a, b) => (
        Number(b.online) - Number(a.online)
        || sessionActivityAt(b.session) - sessionActivityAt(a.session)
        || a.session.id.localeCompare(b.session.id)
    ));
}

function sessionWorking(session: Session): boolean {
    return isThinkingFresh(session.thinking === true, session.thinkingAt)
        || hasLiveBackgroundWork(session.agentState?.backgroundTasks, session.agentState?.subagents)
        || hasLiveRigActivity(session.metadata?.activity);
}

function sessionBlocked(session: Session): boolean {
    const requests = session.agentState?.requests;
    return (requests ? Object.keys(requests).length > 0 : false)
        || hasPendingRigCommunications(session.agentState);
}

function aggregateActivity(chats: readonly ProjectChat[]): {
    online: boolean;
    working: boolean;
    blocked: boolean;
} {
    return {
        online: chats.some((chat) => chat.online),
        working: chats.some((chat) => sessionWorking(chat.session)),
        blocked: chats.some((chat) => sessionBlocked(chat.session)),
    };
}

/** Every non-archived session in list-shaped data, with its online state. */
export function collectProjectChats(data: readonly SessionListViewItem[]): ProjectChat[] {
    const chats: ProjectChat[] = [];
    for (const item of data) {
        if (item.type === 'session') {
            if (!isSessionArchived(item.session)) {
                chats.push({ session: item.session, online: item.online === true });
            }
            continue;
        }
        if (item.type === 'active-sessions') {
            // The carousel only carries sessions a channel was reaching when the list was built.
            for (const session of item.sessions) {
                if (!isSessionArchived(session)) chats.push({ session, online: true });
            }
        }
    }
    return chats;
}

export function buildProjectGroups(chats: readonly ProjectChat[]): ProjectGroup[] {
    const projects = new Map<string, {
        group: ProjectGroup;
        checkouts: Map<string, ProjectChat[]>;
    }>();

    for (const chat of chats) {
        const identity = projectIdentityOf(chat.session);
        let project = projects.get(identity.projectId);
        if (!project) {
            project = {
                group: {
                    id: identity.projectId,
                    name: identity.projectName,
                    displayPath: identity.projectDisplayPath,
                    machineId: identity.machineId,
                    machineKey: identity.machineKey,
                    checkouts: [],
                },
                checkouts: new Map(),
            };
            projects.set(identity.projectId, project);
        }
        const checkoutKey = identity.workspaceId;
        const list = project.checkouts.get(checkoutKey);
        if (list) list.push(chat);
        else project.checkouts.set(checkoutKey, [chat]);
    }

    const groups: ProjectGroup[] = [];
    for (const { group, checkouts } of projects.values()) {
        const checkoutList: ProjectCheckout[] = [];
        for (const [workspaceId, checkoutChats] of checkouts) {
            const sample = projectIdentityOf(checkoutChats[0]!.session);
            const orderedForOpen = openOrder(checkoutChats);
            checkoutList.push({
                workspaceId,
                workspaceName: sample.workspaceName,
                projectId: group.id,
                projectName: group.name,
                projectDisplayPath: group.displayPath,
                machineId: group.machineId,
                machineKey: group.machineKey,
                session: orderedForOpen[0]!,
                tabs: tabOrder(checkoutChats),
                ...aggregateActivity(checkoutChats),
            });
        }
        checkoutList.sort((a, b) => {
            if (a.workspaceId === '' && b.workspaceId !== '') return -1;
            if (b.workspaceId === '' && a.workspaceId !== '') return 1;
            return sessionActivityAt(b.session.session) - sessionActivityAt(a.session.session)
                || a.workspaceId.localeCompare(b.workspaceId);
        });
        group.checkouts = checkoutList;
        groups.push(group);
    }

    groups.sort((a, b) => (
        Number(a.machineId === null) - Number(b.machineId === null)
        || a.name.localeCompare(b.name)
        || a.id.localeCompare(b.id)
    ));
    return groups;
}

/**
 * Fold one host group's chat rows down to one row per checkout.
 *
 * The sidebar's own project → host headers stay exactly as they are; only the
 * repeated chats inside one directory disappear. The row that remains is the
 * chat tapping the checkout would open (a reachable one first, then the most
 * recently active), and it stays selected while any of its chats is open.
 */
export function foldSidebarSessions<
    T extends { session: Session; online?: boolean; selected?: boolean },
>(rows: readonly T[]): T[] {
    if (rows.length <= 1) return [...rows];
    const groups = new Map<string, T[]>();
    for (const row of rows) {
        const key = checkoutKeyOfSession(row.session);
        const members = groups.get(key);
        if (members) members.push(row);
        else groups.set(key, [row]);
    }
    if (groups.size === rows.length) return [...rows];

    const emitted = new Set<string>();
    const result: T[] = [];
    for (const row of rows) {
        const key = checkoutKeyOfSession(row.session);
        if (emitted.has(key)) continue;
        emitted.add(key);
        const members = groups.get(key)!;
        if (members.length === 1) {
            result.push(row);
            continue;
        }
        const ordered = [...members].sort((a, b) => (
            Number(b.online === true) - Number(a.online === true)
            || sessionActivityAt(b.session) - sessionActivityAt(a.session)
            || a.session.id.localeCompare(b.session.id)
        ));
        const representative = ordered[0]!;
        const selected = members.some((member) => member.selected === true);
        result.push(
            representative.selected === selected
                ? representative
                : { ...representative, selected },
        );
    }
    return result;
}

/**
 * Which checkout tab to open after archiving another one.
 *
 * Prefer the next tab to the right (newer chat); when the archived one is last, fall back to the
 * previous tab. Null means the archived chat was the checkout's only live chat.
 */
export function nextCheckoutTabAfterArchive(
    tabs: readonly ProjectChat[],
    archivedSessionId: string,
): ProjectChat | null {
    const index = tabs.findIndex((chat) => chat.session.id === archivedSessionId);
    if (index < 0) return null;
    const remaining = tabs.filter((chat) => chat.session.id !== archivedSessionId);
    if (remaining.length === 0) return null;
    return remaining[Math.min(index, remaining.length - 1)] ?? null;
}

function nonEmptyText(value: string | undefined | null): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

/**
 * What the session header calls the checkout while the home is grouped by project.
 *
 * Mirrors new iOS (`WorktreeCheckout.headerTitle`): the worktree/workspace name, else the branch
 * the chat runs on (live git status first, then the metadata branch), else the project's name —
 * never the chat's own name, which its tab carries. In flat grouping the header keeps the chat
 * title.
 */
export function checkoutHeaderTitle(
    checkout: Pick<ProjectCheckout, 'workspaceName' | 'projectName'>,
    metadata: Metadata | null | undefined,
    gitStatus: Pick<GitStatus, 'branch'> | null | undefined,
): string {
    return nonEmptyText(checkout.workspaceName)
        ?? nonEmptyText(metadata?.workspace?.name)
        ?? nonEmptyText(gitStatus?.branch)
        ?? nonEmptyText(metadata?.gitBranch)
        ?? nonEmptyText(metadata?.branchName)
        ?? nonEmptyText(metadata?.worktreeBranch)
        ?? nonEmptyText(checkout.projectName)
        ?? '';
}

export interface ProjectCheckoutLocation {
    project: ProjectGroup;
    checkout: ProjectCheckout;
}

/**
 * The checkout a chat runs in, with its sibling chats. Uses all sessions in the list data
 * (not the visible-only subset) so switching tabs never hides an inactive sibling.
 */
export function findProjectCheckout(
    data: readonly SessionListViewItem[] | null,
    sessionId: string,
): ProjectCheckoutLocation | null {
    if (!data) return null;
    const groups = buildProjectGroups(collectProjectChats(data));
    for (const project of groups) {
        for (const checkout of project.checkouts) {
            if (checkout.tabs.some((chat) => chat.session.id === sessionId)) {
                return { project, checkout };
            }
        }
    }
    return null;
}
