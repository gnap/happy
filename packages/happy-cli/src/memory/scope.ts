/**
 * Resolve a session's workspace into stable memory anchors and scopes.
 *
 * No harness is part of the identity: two sessions in the same checkout/branch resolve the same
 * worktree and repository ids regardless of whether they run Happy Harness, Claude Code, Codex or
 * Antigravity. The resolver is pure except for path canonicalization (which uses realpath when the
 * path exists, with an injectable override for tests).
 */
import { realpathSync } from 'node:fs';
import { basename, resolve as resolvePath } from 'node:path';
import {
    entityIdFor,
    predicateIdForBuiltin,
    type MemorySource,
    type MemoryValue,
    SYSTEM_SOURCE,
} from './model';
import type { MemoryAssertionRecord } from './model';
import type { MemoryState } from './journal';

export type MemoryScopeLevel = 'session' | 'worktree' | 'repository' | 'user' | 'computer' | 'global';

/** Nearest-first numbering used for `cardinality: one` conflict resolution and retrieval ordering. */
export const MEMORY_SCOPE_RANK: Readonly<Record<MemoryScopeLevel, number>> = Object.freeze({
    session: 0,
    worktree: 1,
    repository: 2,
    user: 3,
    computer: 3,
    global: 4,
});

export type MemoryRepositoryIdentity = {
    /** Canonical identity key inside the repository baseId hash, e.g. `project:<id>` or `remote:github.com/org/repo`. */
    readonly key: string;
    readonly source: 'project-id' | 'git-remote' | 'git-root' | 'workspace-path';
};

export type MemoryScopeInput = {
    /** Stable session identity: prefer `sessionUid`, fall back to the CLI tag. */
    sessionKey?: string | null;
    sessionName?: string | null;
    parentSessionKey?: string | null;
    workspacePath?: string | null;
    projectId?: string | null;
    projectPath?: string | null;
    projectName?: string | null;
    gitRoot?: string | null;
    gitRemote?: string | null;
    branchName?: string | null;
    isWorktree?: boolean;
    userId?: string | null;
    userName?: string | null;
    computerId?: string | null;
    computerName?: string | null;
    /** Test seam for path normalization; defaults to realpath (or absolute path when missing). */
    resolvePath?: (path: string) => string;
};

export type MemoryScopeEntityDescriptor = {
    readonly id: string;
    readonly baseType: string;
    readonly baseId: string;
    readonly type: string;
    readonly name?: string;
    readonly url?: string;
};

export type MemoryScopeRelation = {
    readonly subjectId: string;
    readonly predicateId: string;
    readonly predicateName: string;
    readonly value: MemoryValue;
};

export type MemoryScopeEntry = {
    readonly key: string;
    readonly level: MemoryScopeLevel;
    readonly rank: number;
    readonly entityId?: string;
};

export type MemoryScope = {
    readonly sessionId?: string;
    readonly worktreeId?: string;
    readonly repositoryId?: string;
    readonly userId?: string;
    readonly computerId?: string;
    readonly repositoryIdentity?: MemoryRepositoryIdentity;
    readonly worktreeKey?: string;
    /** All scopes visible to the session, nearest-first (includes `global`). */
    readonly scopes: readonly MemoryScopeEntry[];
    /** Entity descriptors and relations needed to materialize the anchors in the journal. */
    readonly entities: readonly MemoryScopeEntityDescriptor[];
    readonly relations: readonly MemoryScopeRelation[];
};

function trimmed(value: string | null | undefined): string | undefined {
    if (typeof value !== 'string') return undefined;
    const next = value.trim();
    return next.length > 0 ? next : undefined;
}

function defaultResolvePath(path: string): string {
    const absolute = resolvePath(path);
    try {
        return realpathSync.native ? realpathSync.native(absolute) : realpathSync(absolute);
    } catch {
        return absolute;
    }
}

export function normalizeMemoryPath(
    value: string | null | undefined,
    resolver: (path: string) => string = defaultResolvePath,
): string | undefined {
    const raw = trimmed(value);
    if (!raw) return undefined;
    try {
        return resolver(raw);
    } catch {
        return resolvePath(raw);
    }
}

/**
 * Canonicalize a Git remote URL for cross-machine repository identity.
 *
 * Strips credentials, scheme and `.git`; hostnames are lowercased while the repository path stays
 * as written. Both `git@github.com:org/repo.git` and `https://user@github.com/org/repo.git` map
 * to `github.com/org/repo`.
 */
export function normalizeGitRemote(value: string | null | undefined): string | undefined {
    let raw = trimmed(value);
    if (!raw) return undefined;
    // Strip trailing slashes and `.git` before parsing scp-like syntax or URLs.
    raw = raw.replace(/\/+$/, '').replace(/\.git$/i, '');
    if (!raw) return undefined;

    let host: string | undefined;
    let path: string | undefined;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        try {
            const url = new URL(raw);
            host = url.hostname.toLowerCase();
            path = url.pathname;
        } catch {
            return undefined;
        }
    } else {
        // `[user@]host:path`, deliberately not matching a Windows drive or plain local path.
        const match = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(raw);
        if (match) {
            host = match[1]!.toLowerCase();
            path = match[2]!;
        } else {
            return undefined;
        }
    }
    const cleaned = path?.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!host || !cleaned) return undefined;
    // Provider SSH host aliases point at the same repository as the canonical host.
    const canonicalHost = host === 'ssh.bitbucket.org'
        ? 'bitbucket.org'
        : host === 'ssh.github.com'
            ? 'github.com'
            : host;
    return `${canonicalHost}/${cleaned}`;
}

function resolveRepositoryIdentity(input: MemoryScopeInput, pathResolver: (path: string) => string): MemoryRepositoryIdentity | undefined {
    const projectId = trimmed(input.projectId);
    if (projectId) {
        return { key: `project:${projectId}`, source: 'project-id' };
    }
    const remote = normalizeGitRemote(input.gitRemote);
    if (remote) {
        return { key: `remote:${remote}`, source: 'git-remote' };
    }
    const gitRoot = normalizeMemoryPath(input.gitRoot ?? input.projectPath, pathResolver);
    if (gitRoot) {
        return { key: `gitroot:${gitRoot}`, source: 'git-root' };
    }
    const workspace = normalizeMemoryPath(input.workspacePath, pathResolver);
    if (workspace) {
        return { key: `workspace:${workspace}`, source: 'workspace-path' };
    }
    return undefined;
}

function reflect(baseType: string, key: string, type: string, name?: string, url?: string): MemoryScopeEntityDescriptor {
    const id = entityIdFor(baseType, key);
    return {
        id,
        baseType,
        baseId: id.slice(baseType.length + 1),
        type,
        ...(name ? { name } : {}),
        ...(url ? { url } : {}),
    };
}

function relation(subjectId: string, predicateName: string, value: MemoryValue): MemoryScopeRelation {
    return {
        subjectId,
        predicateId: predicateIdForBuiltin(predicateName),
        predicateName,
        value,
    };
}

/**
 * Resolve the anchors for one session/workspace.
 *
 * Identity precedence:
 * - repository: catalog `projectId` > normalized Git remote > normalized Git root > workspace path;
 * - worktree: repository + branch when the repository has a stable cross-machine identity
 *   (`projectId` or normalized Git remote), otherwise repository + normalized checkout root +
 *   branch; same branch shares across checkout paths/machines, different branches stay separate;
 * - session: caller-provided stable `sessionKey` (uid preferred over tag);
 * - user/computer: optional identity keys.
 */
export function resolveMemoryScope(input: MemoryScopeInput): MemoryScope {
    const pathResolver = input.resolvePath ?? defaultResolvePath;
    const repositoryIdentity = resolveRepositoryIdentity(input, pathResolver);
    const workspacePath = normalizeMemoryPath(input.workspacePath, pathResolver);
    const gitRoot = normalizeMemoryPath(input.gitRoot ?? input.projectPath, pathResolver);
    const checkoutRoot = input.isWorktree
        ? (workspacePath ?? gitRoot)
        : (gitRoot ?? workspacePath ?? normalizeMemoryPath(input.projectPath, pathResolver));
    const branch = trimmed(input.branchName) ?? '';

    const entities: MemoryScopeEntityDescriptor[] = [];
    const relations: MemoryScopeRelation[] = [];

    let repositoryId: string | undefined;
    if (repositoryIdentity) {
        const projectName = trimmed(input.projectName)
            ?? (checkoutRoot ? basename(checkoutRoot) : undefined);
        const repository = reflect('repository', repositoryIdentity.key, 'Repository', projectName);
        repositoryId = repository.id;
        entities.push(repository);
    }

    let worktreeId: string | undefined;
    let worktreeKey: string | undefined;
    const stableRepository = repositoryIdentity?.source === 'project-id'
        || repositoryIdentity?.source === 'git-remote';
    const worktreeIdentity = repositoryIdentity
        ? stableRepository && branch
            ? `branch:${branch}`
            : checkoutRoot
                ? `${checkoutRoot}|${branch}`
                : branch
                    ? `branch:${branch}`
                    : undefined
        : undefined;
    if (repositoryIdentity && worktreeIdentity) {
        worktreeKey = `${repositoryIdentity.key}|${worktreeIdentity}`;
        const worktree = reflect(
            'worktree',
            worktreeKey,
            'Worktree',
            branch || (checkoutRoot ? basename(checkoutRoot) : undefined),
        );
        worktreeId = worktree.id;
        entities.push(worktree);
        if (repositoryId) {
            relations.push(relation(worktreeId, 'core/repository', { kind: 'entity', entityId: repositoryId }));
        }
    }

    let userId: string | undefined;
    const userKey = trimmed(input.userId) ?? trimmed(input.userName);
    if (userKey) {
        const user = reflect('user', userKey, 'User', trimmed(input.userName) ?? userKey);
        userId = user.id;
        entities.push(user);
    }

    let computerId: string | undefined;
    const computerKey = trimmed(input.computerId) ?? trimmed(input.computerName);
    if (computerKey) {
        const computer = reflect('computer', computerKey, 'Computer', trimmed(input.computerName) ?? computerKey);
        computerId = computer.id;
        entities.push(computer);
    }

    let sessionId: string | undefined;
    const sessionKey = trimmed(input.sessionKey);
    if (sessionKey) {
        const session = reflect('session', sessionKey, 'Session', trimmed(input.sessionName));
        sessionId = session.id;
        entities.push(session);
        if (repositoryId) {
            relations.push(relation(sessionId, 'core/repository', { kind: 'entity', entityId: repositoryId }));
        }
        if (userId) {
            relations.push(relation(sessionId, 'core/owner', { kind: 'entity', entityId: userId }));
        }
        if (computerId) {
            relations.push(relation(sessionId, 'core/computer', { kind: 'entity', entityId: computerId }));
        }
        const parentKey = trimmed(input.parentSessionKey);
        if (parentKey && parentKey !== sessionKey) {
            const parent = entityIdFor('session', parentKey);
            if (!entities.some((entity) => entity.id === parent)) {
                entities.push(reflect('session', parentKey, 'Session'));
            }
            relations.push(relation(sessionId, 'core/parent', { kind: 'entity', entityId: parent }));
        }
    }

    const scopes: MemoryScopeEntry[] = [];
    if (sessionId) scopes.push({ key: sessionId, level: 'session', rank: MEMORY_SCOPE_RANK.session, entityId: sessionId });
    if (worktreeId) scopes.push({ key: worktreeId, level: 'worktree', rank: MEMORY_SCOPE_RANK.worktree, entityId: worktreeId });
    if (repositoryId) scopes.push({ key: repositoryId, level: 'repository', rank: MEMORY_SCOPE_RANK.repository, entityId: repositoryId });
    if (userId) scopes.push({ key: userId, level: 'user', rank: MEMORY_SCOPE_RANK.user, entityId: userId });
    if (computerId) scopes.push({ key: computerId, level: 'computer', rank: MEMORY_SCOPE_RANK.computer, entityId: computerId });
    scopes.push({ key: 'global', level: 'global', rank: MEMORY_SCOPE_RANK.global });

    return {
        ...(sessionId ? { sessionId } : {}),
        ...(worktreeId ? { worktreeId } : {}),
        ...(repositoryId ? { repositoryId } : {}),
        ...(userId ? { userId } : {}),
        ...(computerId ? { computerId } : {}),
        ...(repositoryIdentity ? { repositoryIdentity } : {}),
        ...(worktreeKey ? { worktreeKey } : {}),
        scopes,
        entities,
        relations,
    };
}

/** Rank of a scope key for this session; `Infinity` means the scope is not visible. */
export function memoryScopeRank(scope: MemoryScope, scopeKey: string | undefined): number {
    if (scopeKey === undefined) return MEMORY_SCOPE_RANK.global;
    return scope.scopes.find((entry) => entry.key === scopeKey)?.rank ?? Number.POSITIVE_INFINITY;
}

/** The nearest scope a new fact should default to when the caller names none. */
export function defaultAssertionScope(scope: MemoryScope): string {
    return scope.sessionId ?? scope.worktreeId ?? scope.repositoryId ?? scope.userId ?? scope.computerId ?? 'global';
}

export type ScopedAssertionSelection = {
    readonly assertions: readonly MemoryAssertionRecord[];
    /** Live assertions hidden by a nearer `cardinality: one` fact (with the winner). */
    readonly suppressed: readonly {
        readonly assertion: MemoryAssertionRecord;
        readonly winnerId: string;
        readonly reason: 'scope-precedence' | 'newer';
    }[];
};

/**
 * Select live assertions visible to a scope, applying `cardinality: one` conflicts.
 *
 * Visible scopes are exactly the session's anchors plus `global`; facts from another repository
 * never enter the candidate set. For a `one` predicate the winner is the nearest scope, then the
 * newest assertion; losers are returned as `suppressed` so callers can surface provenance instead
 * of silently merging. Disabled entities and their links are excluded from injection by default.
 */
export function selectScopedAssertions(
    state: MemoryState,
    scope: MemoryScope,
    options: { includeDisabled?: boolean } = {},
): ScopedAssertionSelection {
    const includeDisabled = options.includeDisabled === true;
    const disabled = (entityId: string): boolean => !includeDisabled && state.entities.get(entityId)?.disabled === true;

    const candidates: MemoryAssertionRecord[] = [];
    for (const assertion of state.assertions) {
        if (assertion.retractedAt !== null) continue;
        const rank = memoryScopeRank(scope, assertion.scope);
        if (!Number.isFinite(rank)) continue;
        if (disabled(assertion.subjectId)) continue;
        if (assertion.value.kind === 'entity' && disabled(assertion.value.entityId)) continue;
        candidates.push(assertion);
    }

    const byGroup = new Map<string, MemoryAssertionRecord[]>();
    for (const assertion of candidates) {
        const key = `${assertion.subjectId}\u0000${assertion.predicateId}`;
        const list = byGroup.get(key);
        if (list) list.push(assertion);
        else byGroup.set(key, [assertion]);
    }

    const selected: MemoryAssertionRecord[] = [];
    const suppressed: ScopedAssertionSelection['suppressed'][number][] = [];
    const ordered = [...byGroup.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [, group] of ordered) {
        const predicate = state.predicates.get(group[0]!.predicateId);
        const sorted = [...group].sort((a, b) => {
            const rankDiff = memoryScopeRank(scope, a.scope) - memoryScopeRank(scope, b.scope);
            if (rankDiff !== 0) return rankDiff;
            if (a.assertedAt !== b.assertedAt) return b.assertedAt - a.assertedAt;
            return a.id.localeCompare(b.id);
        });
        if (predicate?.cardinality !== 'one') {
            selected.push(...sorted);
            continue;
        }
        const winner = sorted[0]!;
        selected.push(winner);
        for (const loser of sorted.slice(1)) {
            const winnerRank = memoryScopeRank(scope, winner.scope);
            const loserRank = memoryScopeRank(scope, loser.scope);
            suppressed.push({
                assertion: loser,
                winnerId: winner.id,
                reason: loserRank > winnerRank ? 'scope-precedence' : 'newer',
            });
        }
    }
    return { assertions: selected, suppressed };
}

/**
 * Ensure scope descriptors and links exist in a journal-backed store.
 *
 * Kept as a helper here so resolver tests remain pure and services can materialize anchors
 * idempotently: existing entities are not duplicated, and an identical live link assertion is
 * not appended again when another session resolves the same repository/worktree.
 */
export type MemoryScopeWriter = {
    ensureReflectedEntity(input: {
        id: string;
        baseType: string;
        baseId: string;
        type: string;
        name?: string;
        url?: string;
        source?: MemorySource;
        at?: number;
    }): string;
    ensureAssertion(input: {
        subjectId: string;
        predicateId: string;
        value: MemoryValue;
        source?: MemorySource;
        scope: string;
        at?: number;
    }): string;
};

export function materializeMemoryScope(scope: MemoryScope, store: MemoryScopeWriter): void {
    const source = SYSTEM_SOURCE;
    for (const entity of scope.entities) {
        store.ensureReflectedEntity({
            id: entity.id,
            baseType: entity.baseType,
            baseId: entity.baseId,
            type: entity.type,
            ...(entity.name ? { name: entity.name } : {}),
            ...(entity.url ? { url: entity.url } : {}),
            source,
        });
    }
    for (const link of scope.relations) {
        store.ensureAssertion({
            subjectId: link.subjectId,
            predicateId: link.predicateId,
            value: link.value,
            source,
            // Structural entity links belong to the subject's own scope (repository for worktree,
            // session for the session's links) so a different repository never sees them.
            scope: link.subjectId,
        });
    }
}
