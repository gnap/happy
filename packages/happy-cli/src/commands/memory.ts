/**
 * Local memory debugging commands: `happy memory ...`.
 *
 * Reads prefer the running daemon (the resident single writer + live in-memory journal) and fall
 * back to the local `memory.git` repository when the daemon or its debug routes are unavailable.
 * Writes always go through the daemon control server; the CLI never writes the Git repo itself.
 */
import chalk from 'chalk';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { readSettings } from '@/persistence';
import { postDaemonMemoryControl } from '@/daemon/controlClient';
import { GitMemoryJournal, DEFAULT_MEMORY_REF } from '@/memory/gitJournal';
import { emptyMemoryState, type MemoryJournalEntry } from '@/memory/journal';
import { MemoryService } from '@/memory/service';
import { MemoryStore } from '@/memory/store';
import { projectV0MemoryGraph } from '@/memory/v0';
import { verifyMemoryRepository } from '@/memory/verify';
import { callMemoryService } from '@/memory/serviceClient';
import { handleMemoryRpc } from '@/memory/daemon';
import { resolveMemoryScope, type MemoryScopeInput } from '@/memory/scope';
import { memoryScopeInputForDirectory, type LocalScopeOverrides } from '@/memory/localScope';
import type { MemorySource, MemoryValue, MemoryValueType } from '@/memory/model';
import { BUILD_VERSION } from '@/version';

const BOOLEAN_FLAGS = new Set([
    'json',
    'help',
    'offline',
    'define',
    'is-worktree',
    'no-worktree',
    'truncated',
    'all',
]);

type Parsed = {
    positionals: string[];
    flags: Map<string, string | true>;
};

function parseArgs(argv: string[]): Parsed {
    const positionals: string[] = [];
    const flags = new Map<string, string | true>();
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        if (!arg.startsWith('--')) {
            positionals.push(arg);
            continue;
        }
        const raw = arg.slice(2);
        const equals = raw.indexOf('=');
        if (equals !== -1) {
            flags.set(raw.slice(0, equals), raw.slice(equals + 1));
            continue;
        }
        if (BOOLEAN_FLAGS.has(raw)) {
            flags.set(raw, true);
            continue;
        }
        const value = argv[index + 1];
        if (value === undefined) {
            throw new Error(`Missing value for --${raw}`);
        }
        flags.set(raw, value);
        index += 1;
    }
    return { positionals, flags };
}

function flagString(parsed: Parsed, name: string): string | undefined {
    const value = parsed.flags.get(name);
    return typeof value === 'string' ? value : undefined;
}

function hasFlag(parsed: Parsed, name: string): boolean {
    return parsed.flags.has(name);
}

function expandCwd(parsed: Parsed): string {
    const raw = flagString(parsed, 'cwd') ?? process.cwd();
    const home = process.env.HOME ?? process.env.USERPROFILE ?? '/';
    if (raw === '~') return home;
    if (raw.startsWith('~/')) return join(home, raw.slice(2));
    return raw;
}

async function scopeInputFromFlags(parsed: Parsed): Promise<MemoryScopeInput> {
    const cwd = expandCwd(parsed);
    const settings = await readSettings().catch(() => undefined);
    const overrides: LocalScopeOverrides = {};
    if (flagString(parsed, 'session')) overrides.sessionKey = flagString(parsed, 'session');
    if (flagString(parsed, 'session-name')) overrides.sessionName = flagString(parsed, 'session-name');
    if (flagString(parsed, 'parent-session')) overrides.parentSessionKey = flagString(parsed, 'parent-session');
    if (flagString(parsed, 'project-id')) overrides.projectId = flagString(parsed, 'project-id');
    if (flagString(parsed, 'project-name')) overrides.projectName = flagString(parsed, 'project-name');
    if (flagString(parsed, 'project-path')) overrides.projectPath = flagString(parsed, 'project-path');
    if (flagString(parsed, 'branch')) overrides.branchName = flagString(parsed, 'branch');
    if (flagString(parsed, 'remote')) overrides.gitRemote = flagString(parsed, 'remote');
    if (flagString(parsed, 'git-root')) overrides.gitRoot = flagString(parsed, 'git-root');
    if (hasFlag(parsed, 'is-worktree')) overrides.isWorktree = true;
    if (hasFlag(parsed, 'no-worktree')) overrides.isWorktree = false;
    const machineId = flagString(parsed, 'machine-id') ?? settings?.machineId;
    if (machineId) overrides.machineId = machineId;
    if (flagString(parsed, 'user-id')) overrides.userId = flagString(parsed, 'user-id');
    if (flagString(parsed, 'user-name')) overrides.userName = flagString(parsed, 'user-name');
    if (flagString(parsed, 'computer-name')) overrides.computerName = flagString(parsed, 'computer-name');
    return memoryScopeInputForDirectory(cwd, overrides, {
        ...(machineId ? { hostname: hostname() } : {}),
    });
}

function liveSessionTarget(parsed: Parsed): { sessionId?: string; sessionTag?: string } | undefined {
    const sessionId = flagString(parsed, 'session-id');
    const sessionTag = flagString(parsed, 'session-tag');
    if (!sessionId && !sessionTag) return undefined;
    return {
        ...(sessionId ? { sessionId } : {}),
        ...(sessionTag ? { sessionTag } : {}),
    };
}

function liveOfflineError(): never {
    throw new Error('A live session reference needs the daemon; omit --session-id/--session-tag to resolve scope locally');
}

function scopeSummary(scope: ReturnType<typeof resolveMemoryScope>): Record<string, unknown> {
    return {
        ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
        ...(scope.worktreeId ? { worktreeId: scope.worktreeId } : {}),
        ...(scope.repositoryId ? { repositoryId: scope.repositoryId } : {}),
        ...(scope.userId ? { userId: scope.userId } : {}),
        ...(scope.computerId ? { computerId: scope.computerId } : {}),
        ...(scope.repositoryIdentity ? { repositoryIdentity: scope.repositoryIdentity } : {}),
        scopes: scope.scopes.map((entry) => ({ key: entry.key, level: entry.level, rank: entry.rank })),
    };
}

function memoryRepoPath(): string {
    return join(configuration.happyHomeDir, 'memory.git');
}

function errorText(result: Record<string, unknown> | null | undefined): string {
    if (result && typeof result.error === 'string') return result.error;
    return 'Unknown daemon error';
}

function canFallbackOffline(error: string): boolean {
    return /No daemon running|No daemon state|stale|HTTP 404|memory service is unavailable/i.test(error);
}

type ReadMode = 'services' | 'daemon' | 'offline';

async function runRead<T>(
    parsed: Parsed,
    path: string,
    body: Record<string, unknown>,
    offline: () => Promise<T>,
    direct?: () => Promise<Record<string, unknown> | null>,
): Promise<{ value: T; mode: ReadMode; note?: string }> {
    if (hasFlag(parsed, 'offline')) {
        return { value: await offline(), mode: 'offline', note: '--offline' };
    }
    if (direct) {
        const result = await direct();
        if (result) {
            if (result.ok === false && typeof result.error === 'string') {
                throw new Error(result.error);
            }
            return { value: result as T, mode: 'services' };
        }
    }
    const response = await postDaemonMemoryControl(path, body) as Record<string, unknown>;
    if (!response || typeof response.error !== 'string') {
        if (response && response.ok === false) {
            throw new Error(errorText(response));
        }
        return { value: response as T, mode: 'daemon' };
    }
    const message = errorText(response);
    if (!canFallbackOffline(message)) {
        throw new Error(message);
    }
    return { value: await offline(), mode: 'offline', note: message };
}

type DaemonWriteTarget =
    | { scope: MemoryScopeInput }
    | { sessionId?: string; sessionTag?: string };

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJournalSlice(parsed: Parsed, offset: number, limit: number): Promise<{
    mode: ReadMode;
    entries: MemoryJournalEntry[];
    total?: number;
}> {
    if (!hasFlag(parsed, 'offline')) {
        const direct = await callMemoryService({ type: 'journal', limit, offset });
        if (direct && direct.ok !== false) {
            return { mode: 'services', entries: (direct.entries ?? []) as MemoryJournalEntry[] };
        }
    }
    const result = await runRead(parsed, '/memory/journal', { limit, offset }, async () => {
        const git = offlineJournal();
        const entries = git.isRepository() ? git.read(DEFAULT_MEMORY_REF).entries : [];
        return {
            ok: true,
            total: entries.length,
            entries: entries.slice(offset, offset + limit),
        };
    });
    const value = result.value as Record<string, unknown>;
    return {
        mode: result.mode,
        entries: (value.entries ?? []) as MemoryJournalEntry[],
        ...(typeof value.total === 'number' ? { total: value.total } : {}),
    };
}

async function runDaemonWrite(
    target: DaemonWriteTarget,
    request: Record<string, unknown>,
    source: MemorySource,
): Promise<Record<string, unknown>> {
    const response = await postDaemonMemoryControl('/memory/request', { ...target, request, source }) as Record<string, unknown>;
    if (!response) throw new Error('Empty response from daemon');
    if (typeof response.error === 'string') throw new Error(response.error);
    if (response.ok !== true) throw new Error(errorText(response));
    return response;
}

function offlineJournal(): GitMemoryJournal {
    return new GitMemoryJournal({ repoPath: memoryRepoPath(), ref: DEFAULT_MEMORY_REF });
}

function offlineStore(): MemoryStore {
    const git = offlineJournal();
    return git.isRepository() ? git.readStore(DEFAULT_MEMORY_REF) : new MemoryStore();
}

function offlineStatus(scopeInput?: MemoryScopeInput): Record<string, unknown> {
    const repoPath = memoryRepoPath();
    const git = offlineJournal();
    const scope = scopeInput ? resolveMemoryScope(scopeInput) : undefined;
    if (!git.isRepository()) {
        return {
            repoPath,
            ref: DEFAULT_MEMORY_REF,
            head: null,
            baseHead: null,
            revision: 0,
            pendingFlush: false,
            journalEntries: 0,
            entities: 0,
            predicates: emptyMemoryState().predicates.size,
            assertions: 0,
            liveAssertions: 0,
            initialized: false,
            ...(scope ? { scope: scopeSummary(scope) } : {}),
        };
    }
    const store = git.readStore(DEFAULT_MEMORY_REF);
    const state = store.getState();
    return {
        repoPath,
        ref: DEFAULT_MEMORY_REF,
        head: git.headCommit(DEFAULT_MEMORY_REF) ?? null,
        baseHead: git.headCommit(DEFAULT_MEMORY_REF) ?? null,
        revision: store.revision,
        pendingFlush: false,
        journalEntries: store.journalEntries().length,
        entities: state.entities.size,
        predicates: state.predicates.size,
        assertions: state.assertions.length,
        liveAssertions: state.assertions.filter((assertion) => assertion.retractedAt === null).length,
        initialized: true,
        ...(scope ? { scope: scopeSummary(scope) } : {}),
    };
}

function parseMemoryValue(text: string, valueType: MemoryValueType): MemoryValue {
    switch (valueType) {
        case 'text':
            return { kind: 'text', text };
        case 'entity':
            return { kind: 'entity', entityId: text };
        case 'number': {
            const parsed = Number(text);
            if (!Number.isFinite(parsed)) throw new Error(`Invalid number value: ${text}`);
            return { kind: 'number', number: parsed };
        }
        case 'boolean': {
            if (text !== 'true' && text !== 'false') throw new Error('Boolean value must be true or false');
            return { kind: 'boolean', boolean: text === 'true' };
        }
        case 'timestamp': {
            const numeric = /^-?\d+$/.test(text) ? Number(text) : Date.parse(text);
            if (!Number.isFinite(numeric)) throw new Error(`Invalid timestamp value: ${text}`);
            return { kind: 'timestamp', at: numeric };
        }
        case 'json': {
            try {
                JSON.parse(text);
            } catch {
                throw new Error('JSON value must be valid JSON');
            }
            return { kind: 'json', json: text };
        }
    }
}

function printScope(scope: ReturnType<typeof resolveMemoryScope>): void {
    const summary = scopeSummary(scope);
    console.log(`repository: ${chalk.cyan(String(summary.repositoryId ?? '(none)'))}`);
    if (summary.repositoryIdentity) {
        const identity = summary.repositoryIdentity as { key: string; source: string };
        console.log(`  identity: ${identity.key} (${identity.source})`);
    }
    if (summary.worktreeId) console.log(`worktree:   ${chalk.cyan(String(summary.worktreeId))}`);
    if (summary.sessionId) console.log(`session:    ${chalk.cyan(String(summary.sessionId))}`);
    if (summary.userId) console.log(`user:       ${chalk.cyan(String(summary.userId))}`);
    if (summary.computerId) console.log(`computer:   ${chalk.cyan(String(summary.computerId))}`);
    console.log('scopes (nearest first):');
    for (const entry of scope.scopes) {
        const level = entry.level === 'global' ? '(global)' : entry.level;
        console.log(`  ${entry.rank}  ${level.padEnd(12)} ${entry.key}`);
    }
    if (scope.entities.length > 0) {
        console.log('entities:');
        for (const entity of scope.entities) {
            console.log(`  ${entity.id}  ${entity.type}${entity.name ? ` "${entity.name}"` : ''}`);
        }
    }
    if (scope.relations.length > 0) {
        console.log('relations:');
        for (const relation of scope.relations) {
            const target = relation.value.kind === 'entity' ? relation.value.entityId : JSON.stringify(relation.value);
            console.log(`  ${relation.subjectId} --${relation.predicateName}--> ${target}`);
        }
    }
}

function printStatus(status: Record<string, unknown>, mode: ReadMode, note?: string): void {
    console.log(`mode:      ${mode}${note ? chalk.gray(` (${note})`) : ''}`);
    if (typeof status.daemonVersion === 'string') {
        const version = status.daemonVersion;
        const mismatch = version !== BUILD_VERSION
            ? chalk.yellow(` (cli ${BUILD_VERSION})`)
            : '';
        console.log(`daemon:    ${version}${status.daemonPid ? ` (pid ${String(status.daemonPid)})` : ''}${mismatch}`);
    }
    console.log(`repo:      ${String(status.repoPath ?? memoryRepoPath())}`);
    console.log(`ref:       ${String(status.ref ?? DEFAULT_MEMORY_REF)}`);
    console.log(`head:      ${status.head ? String(status.head) : '(none)'}`
        + (status.baseHead && status.head && status.baseHead !== status.head
            ? chalk.yellow(` (base ${String(status.baseHead)})`)
            : ''));
    console.log(`revision:  ${String(status.revision ?? 0)}${status.pendingFlush === true ? chalk.yellow(' (pending flush)') : ''}`);
    console.log(`journal:   ${String(status.journalEntries ?? 0)} entries`);
    if (typeof status.pendingSpoolEntries === 'number' && status.pendingSpoolEntries > 0) {
        console.log(`pending:   ${status.pendingSpoolEntries} spooled entries`);
    }
    if (typeof status.lastFlushError === 'string' && status.lastFlushError.length > 0) {
        console.log(`last flush: ${chalk.yellow(status.lastFlushError)}`);
    }
    const remote = status.remote as Record<string, unknown> | undefined;
    if (remote) {
        const state = remote.configured ? 'configured' : 'not configured';
        const synced = typeof remote.lastSyncedAt === 'number'
            ? ` last synced ${new Date(remote.lastSyncedAt).toISOString()}`
            : '';
        console.log(`remote:    ${String(remote.name ?? 'origin')}:${String(remote.branch ?? 'main')} (${state})${synced}`);
        if (typeof remote.head === 'string' && remote.head) console.log(`remote head: ${remote.head}`);
        if (typeof remote.lastSyncError === 'string' && remote.lastSyncError.length > 0) {
            console.log(`remote sync: ${chalk.yellow(remote.lastSyncError)}`);
        }
    }
    console.log(`entities:  ${String(status.entities ?? 0)} (predicates: ${String(status.predicates ?? 0)})`);
    console.log(`assertions: ${String(status.liveAssertions ?? 0)} live / ${String(status.assertions ?? 0)} total`);
    if (status.initialized === false) console.log(chalk.yellow('repository is not initialized yet'));
    const scope = status.scope as Record<string, unknown> | undefined;
    if (scope) {
        console.log('scope:');
        for (const [key, value] of Object.entries(scope)) {
            if (key === 'scopes' || key === 'repositoryIdentity') continue;
            if (typeof value === 'string') console.log(`  ${key.padEnd(11)} ${value}`);
        }
        const scopes = scope.scopes as Array<{ rank: number; level: string; key: string }> | undefined;
        if (scopes) {
            for (const entry of scopes) {
                const level = entry.level === 'global' ? '(global)' : entry.level;
                console.log(`  ${entry.rank}  ${level.padEnd(10)} ${entry.key}`);
            }
        }
    }
}

function formatJournalEntry(entry: MemoryJournalEntry): string {
    const time = new Date(entry.at).toISOString();
    switch (entry.op) {
        case 'predicate':
            return `#${entry.rev} ${time} predicate ${entry.id} (${entry.name} ${entry.valueType}/${entry.cardinality})`;
        case 'entity':
            return `#${entry.rev} ${time} entity ${entry.id}${entry.baseType ? ` [${entry.baseType}]` : ''}`;
        case 'assert':
            return `#${entry.rev} ${time} assert ${entry.id} ${entry.subjectId} ${entry.predicateId} = ${JSON.stringify(entry.value)}`
                + ` source=${entry.source.kind}:${entry.source.id ?? '-'}`
                + `${entry.scope ? ` scope=${entry.scope}` : ''}${entry.evidence ? ` evidence=${JSON.stringify(entry.evidence)}` : ''}`;
        case 'retract':
            return `#${entry.rev} ${time} retract ${entry.id}`
                + (entry.source ? ` source=${entry.source.kind}:${entry.source.id ?? '-'}` : '')
                + `${entry.evidence ? ` evidence=${JSON.stringify(entry.evidence)}` : ''}`;
        case 'disable':
            return `#${entry.rev} ${time} disable ${entry.id}`;
    }
}

function assertScopeOverrides(parsed: Parsed): void {
    const scopeFlags = [
        'cwd', 'session', 'session-name', 'parent-session', 'project-id', 'project-name',
        'project-path', 'branch', 'remote', 'git-root', 'is-worktree', 'no-worktree',
        'machine-id', 'user-id', 'user-name', 'computer-name',
    ];
    // Flags are accepted on every command; nothing to validate here. Kept as a single place to
    // extend if a future flag conflicts with a subcommand flag.
    void parsed;
    void scopeFlags;
}

const USAGE = `
${chalk.bold('happy memory')} - local project memory debugging

${chalk.bold('Usage:')}
  happy memory status [--cwd <dir>] [--json]
  happy memory scope [--cwd <dir>] [--json]
  happy memory graph [--json]
  happy memory entity <entityId>
  happy memory journal [--limit <n>] [--offset <n>] [--json]
  happy memory verify [--json]
  happy memory sync [--json]
  happy memory remote [show|set <url> [--branch <name>]|unset] [--json]
  happy memory watch [--interval <ms>] [--all] [--json]
  happy memory context [--cwd <dir>] [--focus <text>] [--max-facts <n>] [--max-chars <n>] [--json]
  happy memory search [query] [--entity <id>] [--predicate <name>] [--limit <n>] [--json]
  happy memory remember <subjectId> <predicate> <value> [--evidence <text>] [--scope <id>]
                           [--value-type text|number|boolean|timestamp|json|entity]
                           [--define [--cardinality one|many] [--description <text>]] [--json]
  happy memory retract <assertionId> [--evidence <text>] [--json]

${chalk.bold('Scope flags:')}
  --cwd <dir>          Workspace directory (default: current directory)
  --session <key>      Session key/uid to include (default: none for CLI)
  --session-name <n>   Session display name
  --session-id <id>    Resolve scope from a live daemon session (id/tag/uid/wire address)
  --session-tag <tag>  Resolve scope from a live daemon session by tag
  --parent-session <k> Parent session key
  --project-id <id>    Catalog project id
  --project-name <n>   Project display name
  --project-path <p>   Project path override
  --branch <name>      Override detected branch
  --remote <url>       Override detected git remote
  --git-root <path>    Override detected git root
  --is-worktree / --no-worktree
  --machine-id <id>    Override daemon machine id (default from settings)
  --user-id / --user-name / --computer-name <id>
  --offline            Read directly from memory.git without asking the daemon
  --interval <ms>      Poll interval for watch (default 1000)
  --all                With watch, print existing journal entries first

${chalk.bold('Notes:')}
  Reads use the running daemon and fall back to memory.git when no daemon or no debug route is
  available. Writes always go through the daemon single writer. Set HAPPY_HOME_DIR to debug an
  isolated daemon/home.
`;

export async function handleMemoryCommand(argv: string[]): Promise<void> {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === 'help') {
        console.log(USAGE);
        return;
    }
    const subcommand = argv[0]!;
    const parsed = parseArgs(argv.slice(1));
    if (hasFlag(parsed, 'help')) {
        console.log(USAGE);
        return;
    }
    assertScopeOverrides(parsed);

    switch (subcommand) {
        case 'status': {
            const live = liveSessionTarget(parsed);
            const scope = live ? undefined : await scopeInputFromFlags(parsed);
            const result = await runRead(
                parsed,
                '/memory/status',
                live ?? { scope: scope! },
                async (): Promise<Record<string, unknown>> => live ? liveOfflineError() : ({ ok: true, ...offlineStatus(scope) }),
                live ? undefined : () => callMemoryService({ type: 'status', scope: scope! }),
            );
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify({ mode: result.mode, ...result.value }, null, 2));
            } else {
                printStatus(result.value, result.mode, result.note);
            }
            return;
        }
        case 'scope': {
            const live = liveSessionTarget(parsed);
            if (live) {
                const result = await runRead(
                    parsed,
                    '/memory/status',
                    live,
                    async (): Promise<Record<string, unknown>> => liveOfflineError(),
                );
                if (hasFlag(parsed, 'json')) {
                    console.log(JSON.stringify({ mode: result.mode, ...result.value }, null, 2));
                } else {
                    printStatus(result.value, result.mode, result.note);
                }
                return;
            }
            const input = await scopeInputFromFlags(parsed);
            const scope = resolveMemoryScope(input);
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify({
                    input,
                    ...scopeSummary(scope),
                    entities: scope.entities,
                    relations: scope.relations,
                }, null, 2));
            } else {
                console.log(`workspace: ${expandCwd(parsed)}`);
                printScope(scope);
            }
            return;
        }
        case 'graph': {
            const result = await runRead(parsed, '/memory/graph', {
                ...(hasFlag(parsed, 'truncated') ? { truncated: true } : {}),
            }, async () => {
                const git = offlineJournal();
                const graph = git.isRepository()
                    ? git.readStore(DEFAULT_MEMORY_REF).graph({ truncated: hasFlag(parsed, 'truncated') })
                    : projectV0MemoryGraph(emptyMemoryState(), { truncated: false });
                return { ok: true, graph };
            }, () => callMemoryService({
                type: 'graph',
                ...(hasFlag(parsed, 'truncated') ? { truncated: true } : {}),
            }));
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(result.value.graph, null, 2));
            } else {
                if (result.mode === 'offline') {
                    console.error(chalk.gray(`[memory] offline read (${result.note})`));
                }
                console.log(JSON.stringify(result.value.graph, null, 2));
            }
            return;
        }
        case 'entity': {
            const entityId = parsed.positionals[0];
            if (!entityId) throw new Error('Usage: happy memory entity <entityId>');
            const result = await runRead(parsed, '/memory/entity', { entityId }, async () => {
                const git = offlineJournal();
                const entity = git.isRepository() ? git.readStore(DEFAULT_MEMORY_REF).entityDetail(entityId) : undefined;
                if (!entity) throw new Error(`Memory entity ${entityId} not found`);
                return { ok: true, entity };
            }, () => callMemoryService({ type: 'entity', entityId }));
            console.log(JSON.stringify(result.value.entity, null, 2));
            return;
        }
        case 'journal': {
            const limit = flagString(parsed, 'limit') ? Number(flagString(parsed, 'limit')) : 50;
            const offset = flagString(parsed, 'offset') ? Number(flagString(parsed, 'offset')) : 0;
            if (!Number.isFinite(limit) || !Number.isFinite(offset) || limit < 1 || offset < 0) {
                throw new Error('limit must be positive and offset non-negative');
            }
            const result = await runRead(parsed, '/memory/journal', { limit, offset }, async () => {
                const git = offlineJournal();
                const entries = git.isRepository() ? git.read(DEFAULT_MEMORY_REF).entries : [];
                return {
                    ok: true,
                    limit,
                    offset,
                    entries: entries.slice(offset, offset + limit),
                };
            }, () => callMemoryService({ type: 'journal', limit, offset }));
            const entries = (result.value.entries ?? []) as MemoryJournalEntry[];
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(entries, null, 2));
            } else {
                if (result.mode === 'offline') {
                    console.error(chalk.gray(`[memory] offline read (${result.note})`));
                }
                for (const entry of entries) console.log(formatJournalEntry(entry));
            }
            return;
        }
        case 'verify': {
            const report = verifyMemoryRepository({ repoPath: memoryRepoPath() });
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                console.log(`repo:      ${report.repoPath}`);
                console.log(`ref:       ${report.ref}`);
                console.log(`head:      ${report.head ?? '(none)'}`);
                console.log(`journal:   ${report.entries} entries, revision ${report.revision}`);
                console.log(`snapshot:  ${report.snapshotRevision === null ? '(missing)' : `revision ${report.snapshotRevision}`} ${report.snapshotMatches ? chalk.green('ok') : chalk.red('mismatch')}`);
                if (report.problems.length > 0) {
                    for (const problem of report.problems) console.log(chalk.red(`problem:   ${problem}`));
                } else {
                    console.log(chalk.green('ok'));
                }
            }
            if (!report.ok) process.exitCode = 1;
            return;
        }
        case 'remote': {
            const action = parsed.positionals[0] ?? 'show';
            const journal = offlineJournal();
            if (action === 'set') {
                const url = parsed.positionals[1]?.trim();
                if (!url) throw new Error('Usage: happy memory remote set <url> [--branch <branch>]');
                const branch = flagString(parsed, 'branch')?.trim();
                if (branch !== undefined && (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..'))) {
                    throw new Error('--branch must be a valid branch name');
                }
                journal.ensureRepository();
                journal.setRemoteUrl('origin', url);
                if (branch) journal.setConfig('happy.remoteBranch', branch);
                const live = await callMemoryService({ type: 'status' });
                const remote = (live?.remote ?? null) as Record<string, unknown> | null;
                // Apply the new remote/branch immediately when the memory service is running.
                const syncResult = await callMemoryService({ type: 'sync' }, 30_000).catch(() => null);
                if (hasFlag(parsed, 'json')) {
                    console.log(JSON.stringify({
                        ok: true,
                        name: 'origin',
                        url,
                        branch: branch ?? journal.configValue('happy.remoteBranch') ?? 'main',
                        ...(remote ? { service: remote } : {}),
                        ...(syncResult ? { sync: syncResult } : {}),
                    }, null, 2));
                } else {
                    console.log(`configured memory remote origin: ${url}`);
                    console.log(`branch: ${branch ?? journal.configValue('happy.remoteBranch') ?? 'main'}`);
                }
                return;
            }
            if (action === 'unset' || action === 'remove' || action === 'clear') {
                if (journal.isRepository()) {
                    journal.removeRemote('origin');
                    journal.unsetConfig('happy.remoteBranch');
                }
                if (hasFlag(parsed, 'json')) {
                    console.log(JSON.stringify({ ok: true, remote: null }, null, 2));
                } else {
                    console.log('memory remote cleared');
                }
                return;
            }
            if (action !== 'show') throw new Error('Usage: happy memory remote [show|set <url>|unset]');
            const url = journal.isRepository() ? journal.remoteUrl('origin') : undefined;
            const branch = journal.isRepository() ? (journal.configValue('happy.remoteBranch') ?? 'main') : 'main';
            const live = await callMemoryService({ type: 'status' });
            const serviceRemote = (live?.remote ?? null) as Record<string, unknown> | null;
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify({
                    ok: true,
                    configured: Boolean(url),
                    ...(url ? { url, branch } : {}),
                    ...(serviceRemote ? { service: serviceRemote } : {}),
                }, null, 2));
            } else {
                console.log(`remote: ${url ? `origin:${branch}` : '(not configured)'}`);
                if (url) console.log(`url:    ${url}`);
                if (serviceRemote) {
                    const synced = typeof serviceRemote.lastSyncedAt === 'number'
                        ? new Date(serviceRemote.lastSyncedAt).toISOString()
                        : 'never';
                    console.log(`sync:   last ${synced}${serviceRemote.lastSyncError ? ` (error: ${String(serviceRemote.lastSyncError)})` : ''}`);
                }
            }
            return;
        }
        case 'sync': {
            if (hasFlag(parsed, 'offline')) throw new Error('happy memory sync requires the memory service');
            const result = await callMemoryService({ type: 'sync' }, 30_000);
            if (!result) throw new Error('Memory service is not running');
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(result, null, 2));
            } else if (result.ok === false) {
                console.error(chalk.red(String(result.error ?? 'memory remote sync failed')));
            } else {
                console.log(`memory sync: revision ${String(result.revision ?? '?')},`
                    + ` ${result.pushed === true ? 'pushed' : 'up to date'}`
                    + `${result.pulled === true ? ', pulled remote changes' : ''}`);
            }
            if (result.ok === false) process.exitCode = 1;
            return;
        }
        case 'watch': {
            const intervalRaw = flagString(parsed, 'interval');
            const intervalMs = intervalRaw === undefined ? 1_000 : Number(intervalRaw);
            if (!Number.isFinite(intervalMs) || intervalMs < 100) {
                throw new Error('--interval must be a number of milliseconds >= 100');
            }
            let offset = 0;
            let mode: ReadMode = 'daemon';
            const initial = await runRead(parsed, '/memory/status', {}, async () => ({
                ok: true,
                ...offlineStatus(),
                journalEntries: offlineJournal().isRepository()
                    ? offlineJournal().read(DEFAULT_MEMORY_REF).entries.length
                    : 0,
            }), () => callMemoryService({ type: 'status' }));
            mode = initial.mode;
            const initialStatus = initial.value as Record<string, unknown>;
            offset = hasFlag(parsed, 'all') ? 0 : Number(initialStatus.journalEntries ?? 0);
            if (mode === 'offline') {
                console.error(chalk.gray(`[memory] offline watch (${initial.note})`));
            }
            let stopped = false;
            const stop = () => { stopped = true; };
            process.once('SIGINT', stop);
            process.once('SIGTERM', stop);
            try {
                while (!stopped) {
                    if (stopped) break;
                    let entries: MemoryJournalEntry[] = [];
                    try {
                        const slice = await readJournalSlice(parsed, offset, 500);
                        entries = slice.entries;
                        if (slice.mode !== mode) {
                            mode = slice.mode;
                            if (mode === 'offline') console.error(chalk.gray('[memory] daemon unavailable; watching offline repo'));
                        }
                    } catch (error) {
                        console.error(chalk.yellow(`[memory] watch poll failed: ${error instanceof Error ? error.message : String(error)}`));
                    }
                    for (const entry of entries) {
                        if (hasFlag(parsed, 'json')) {
                            console.log(JSON.stringify(entry));
                        } else {
                            console.log(formatJournalEntry(entry));
                        }
                    }
                    if (entries.length > 0) {
                        offset += entries.length;
                        continue;
                    }
                    await sleep(intervalMs);
                }
            } finally {
                process.removeListener('SIGINT', stop);
                process.removeListener('SIGTERM', stop);
            }
            return;
        }
        case 'context':
        case 'search': {
            const live = liveSessionTarget(parsed);
            const scope = live ? undefined : await scopeInputFromFlags(parsed);
            const request = subcommand === 'context'
                ? {
                    op: 'context',
                    ...(flagString(parsed, 'focus') ? { focus: flagString(parsed, 'focus') } : {}),
                    ...(flagString(parsed, 'max-facts') ? { maxFacts: Number(flagString(parsed, 'max-facts')) } : {}),
                    ...(flagString(parsed, 'max-chars') ? { maxChars: Number(flagString(parsed, 'max-chars')) } : {}),
                }
                : {
                    op: 'search',
                    query: parsed.positionals[0] ?? '',
                    ...(flagString(parsed, 'entity') ? { entityId: flagString(parsed, 'entity') } : {}),
                    ...(flagString(parsed, 'predicate') ? { predicate: flagString(parsed, 'predicate') } : {}),
                    ...(flagString(parsed, 'limit') ? { limit: Number(flagString(parsed, 'limit')) } : {}),
                };
            const result = await runRead(
                parsed,
                '/memory/request',
                { ...(live ?? { scope: scope! }), request },
                async (): Promise<Record<string, unknown>> => {
                    if (live) liveOfflineError();
                    const service = new MemoryService({ store: offlineStore() });
                    return await handleMemoryRpc({ service, scope: scope! }, request);
                },
                live ? undefined : () => callMemoryService({ type: 'request', scope: scope!, request }),
            );
            const value = result.value as Record<string, unknown>;
            if (value.ok !== true) throw new Error(errorText(value));
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(value, null, 2));
                return;
            }
            if (result.mode === 'offline') {
                console.error(chalk.gray(`[memory] offline read (${result.note})`));
            }
            if (subcommand === 'context') {
                console.log(String(value.text ?? ''));
                if (value.truncated === true) console.error(chalk.gray('[memory] context truncated'));
                return;
            }
            const entities = (value.entities ?? []) as Array<{ id: string; types?: string[]; name?: string | null; disabled?: boolean }>;
            const assertions = (value.assertions ?? []) as Array<{
                assertionId: string; subjectLabel?: string; subjectId: string; predicateName: string;
                value: string; scope?: string; source?: { kind: string; id: string | null };
                evidence?: string | null;
            }>;
            for (const fact of assertions) {
                console.log(
                    `${fact.assertionId}  [${fact.subjectLabel ?? fact.subjectId}] ${fact.predicateName} = ${fact.value}`
                    + `  scope=${fact.scope ?? 'global'} source=${fact.source?.kind ?? '?'}:${fact.source?.id ?? '-'}`
                    + `${fact.evidence ? `  evidence=${JSON.stringify(fact.evidence)}` : ''}`,
                );
            }
            for (const entity of entities) {
                console.log(`entity ${entity.id}${entity.name ? ` "${entity.name}"` : ''}${entity.disabled ? ' (disabled)' : ''} types=${(entity.types ?? []).join(',')}`);
            }
            return;
        }
        case 'remember': {
            if (hasFlag(parsed, 'offline')) throw new Error('Writes require the daemon; --offline is read-only');
            const [subjectId, predicate, valueText] = parsed.positionals;
            if (!subjectId || !predicate || valueText === undefined) {
                throw new Error('Usage: happy memory remember <subjectId> <predicate> <value> [options]');
            }
            const valueTypeRaw = flagString(parsed, 'value-type') ?? 'text';
            if (!['text', 'number', 'boolean', 'timestamp', 'json', 'entity'].includes(valueTypeRaw)) {
                throw new Error(`Invalid --value-type: ${valueTypeRaw}`);
            }
            const valueType = valueTypeRaw as MemoryValueType;
            const value = parseMemoryValue(valueText, valueType);
            const isName = predicate.includes('/');
            const request: Record<string, unknown> = {
                op: 'remember',
                subjectId,
                ...(isName ? { predicateName: predicate } : { predicateId: predicate }),
                value,
                ...(flagString(parsed, 'evidence') !== undefined ? { evidence: flagString(parsed, 'evidence') } : {}),
                ...(flagString(parsed, 'scope') !== undefined ? { scope: flagString(parsed, 'scope') } : {}),
                ...(hasFlag(parsed, 'define') ? {
                    createPredicate: {
                        valueType,
                        cardinality: flagString(parsed, 'cardinality') ?? 'one',
                        ...(flagString(parsed, 'description') ? { description: flagString(parsed, 'description') } : {}),
                    },
                } : {}),
            };
            if (hasFlag(parsed, 'define')) {
                const cardinality = flagString(parsed, 'cardinality') ?? 'one';
                if (cardinality !== 'one' && cardinality !== 'many') {
                    throw new Error(`Invalid --cardinality: ${cardinality}`);
                }
            }
            const live = liveSessionTarget(parsed);
            const target: DaemonWriteTarget = live ?? { scope: await scopeInputFromFlags(parsed) };
            const direct = 'scope' in target
                ? await callMemoryService({ type: 'request', scope: target.scope, request, source: { kind: 'user', id: 'happy-cli' } })
                : null;
            const result = direct ?? await runDaemonWrite(target, request, { kind: 'user', id: 'happy-cli' });
            if (result.ok !== true) throw new Error(errorText(result));
            if (result.warning) console.error(chalk.yellow(`warning: ${String(result.warning)}`));
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(result, null, 2));
            } else {
                const assertion = result.assertion as Record<string, unknown> | undefined;
                console.log(`remembered ${String(assertion?.id ?? '?')}`);
                if (assertion) {
                    console.log(`  subject:   ${String(assertion.subjectId)}`);
                    console.log(`  predicate: ${String(assertion.predicateId)}`);
                    console.log(`  value:     ${JSON.stringify(assertion.value)}`);
                    console.log(`  scope:     ${String(assertion.scope ?? 'global')}`);
                    if (assertion.evidence) console.log(`  evidence:  ${String(assertion.evidence)}`);
                    console.log(`  source:    ${JSON.stringify(assertion.source)}`);
                }
            }
            return;
        }
        case 'retract': {
            if (hasFlag(parsed, 'offline')) throw new Error('Writes require the daemon; --offline is read-only');
            const assertionId = parsed.positionals[0];
            if (!assertionId) throw new Error('Usage: happy memory retract <assertionId>');
            const live = liveSessionTarget(parsed);
            const target: DaemonWriteTarget = live ?? { scope: await scopeInputFromFlags(parsed) };
            const request = {
                op: 'retract',
                assertionId,
                ...(flagString(parsed, 'evidence') !== undefined ? { evidence: flagString(parsed, 'evidence') } : {}),
            };
            const direct = 'scope' in target
                ? await callMemoryService({ type: 'request', scope: target.scope, request, source: { kind: 'user', id: 'happy-cli' } })
                : null;
            const result = direct ?? await runDaemonWrite(
                target,
                request,
                { kind: 'user', id: 'happy-cli' },
            );
            if (result.ok !== true) throw new Error(errorText(result));
            if (result.warning) console.error(chalk.yellow(`warning: ${String(result.warning)}`));
            if (hasFlag(parsed, 'json')) {
                console.log(JSON.stringify(result, null, 2));
            } else {
                console.log(result.retracted === true ? `retracted ${assertionId}` : `assertion ${assertionId} was not live`);
            }
            return;
        }
        default:
            throw new Error(`Unknown memory command "${subcommand}". Run "happy memory help".`);
    }
}
