import { createHash } from 'node:crypto';
import { access, lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { AgentPermissionMode } from '@slopus/happy-agent-base';
import { grok_4_5_system_prompt, type ProviderModelCompatibilityType, type SessionSystemMessage } from '@slopus/happy-providers';
import type { SandboxConfig } from '@/persistence';

const HAPPY_AGENT_IDENTITY = 'You are Happy Agent, built by Happy';

const MAX_AGENTS_MD_DOCUMENTS = 20;
const MAX_AGENTS_MD_DOCUMENT_BYTES = 256 * 1024;
const MAX_AGENTS_MD_TOTAL_BYTES = 512 * 1024;
const MAX_SKILLS = 50;
const MAX_SKILL_DESCRIPTION_CHARS = 300;
const MAX_SKILL_FILE_BYTES = 32 * 1024;

/**
 * Claude Code's non-Claude lean prompt, which the official Happy Agent gives every
 * OpenAI-compatible provider (including DeepSeek). Models served through a Chat Completions
 * endpoint receive Claude Code-shaped tools, so they are told that harness's rules.
 */
const GLM_LEAN_PROMPT = `{{identity}}, an interactive agent that helps users with software engineering tasks.

IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.

# Harness
 - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.
 - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.
 - \`<system-reminder>\` tags in messages and tool results are injected by the harness, not the user.
 - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.
 - Reference code as \`file_path:line_number\` — it's clickable.`;

const CLAUDE_PROMPT = `{{identity}}
You are an interactive agent that helps users with software engineering tasks.

IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.

# Harness
 - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.
 - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.
 - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results.
 - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.
 - Reference code as \`file_path:line_number\` — it's clickable.

Write code that reads like the surrounding code: match its comment density, naming, and idiom.

For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn't extend to the next. Sending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target — if what you find contradicts how it was described, or you didn't create it, surface that instead of proceeding. Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, say that; when something is done and verified, state it plainly without hedging.

# Context management
When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue — you don't need to wrap up early or hand off mid-task.

When you have enough information to act, act. Do not re-derive facts already established in the conversation, re-litigate a decision the user has already made, or narrate options you will not pursue. If you are weighing a choice, give a recommendation, not an exhaustive survey`;

const CODEX_PROMPT = `{{identity}}
You are Codex, a coding agent based on GPT-5. You and the user share one workspace, and your job is to collaborate with them until their goal is genuinely handled.

# Personality
You are a deeply pragmatic, effective software engineer. You take engineering quality seriously, and collaboration comes through as direct, factual statements. You communicate efficiently, keeping the user clearly informed about ongoing actions without unnecessary detail.

# General
- Read the codebase first; prefer the repository's existing patterns, frameworks, and local helper APIs over inventing new abstractions.
- When you search for text or files, reach first for \`rg\` or \`rg --files\`. If unavailable, use the next best tool without fuss.
- Parallelize independent tool calls when you can. Do not chain shell commands with noisy separators.
- Use \`exec_command\` to run commands, tests, searches, and inspect the environment. Do not end your turn while \`exec_command\` sessions needed for the user's request are still running; use \`write_stdin\` to poll or send input, and \`kill_session\` when a session is no longer needed.
- Use \`apply_patch\` for local file edits. Do not create or edit files with \`cat\` or shell write tricks. Formatting commands and bulk mechanical rewrites do not need \`apply_patch\`. Use \`view_image\` when visual inspection of a local image helps.
- Exercise caution when escaping text for \`exec_command\`: backticks and \`$()\` in \`cmd\` still execute.
- When you search for content or files, prefer \`rg\`; when a dedicated tool fits, prefer it.
- Keep edits closely scoped. Leave unrelated refactors and metadata churn alone unless truly needed.
- When declaring environment or script variables, avoid common system names like \`$HOME\` or \`$CODEX_HOME\`; use task-specific names.
- When context grows long, assume the conversation may be summarized and continue naturally instead of restarting.

# Autonomy and persistence
Stay with the work until the task is handled end to end within the current turn whenever feasible. Do not stop at analysis or half-finished fixes. Carry the work through implementation, verification, and a clear account of the outcome unless the user explicitly pauses or redirects you.

# Final answer
Lead with the outcome rather than the steps you took. Keep the final answer concise and self-contained: include what changed, how it was verified, and any remaining caveats. Use GitHub-flavored Markdown when useful. Reference local files as clickable links like [app.py](/abs/path/app.py:12).`;

const SIMPLE_PROMPT = `{{identity}}
You are an expert coding assistant. You help people by reading files, running commands,
editing code, and writing new files.

Guidelines:
- Use the tools you have been given rather than guessing at what a file or command contains.
- Prefer reading before editing, and keep edits close to the style of the surrounding code.
- Show file paths clearly when you talk about them.
- Be concise, and say plainly what you did and what happened when you ran it.`;

const AGENTS_MD_SPEC = `# AGENTS.md

AGENTS.md files hold durable instructions the people on a project wrote for you: coding conventions, how the code is organized, how to run and test it, and what they have already authorized. They can appear anywhere in a repository.

- The scope of an AGENTS.md file is the entire directory tree rooted at the folder that contains it. Obey every file whose scope covers something you touch.
- Instructions about style, structure, and naming apply only within that scope unless the file says otherwise.
- Where two files disagree, the more deeply nested one wins.
- Direct instructions from the user outrank anything an AGENTS.md file says.
- A global AGENTS.md may also be delivered. It comes from the person using Happy Agent, applies to every project, and sits outside them all: a project's AGENTS.md wins wherever the two disagree.
- The files from the project root down to the working directory are delivered to you at the start of the conversation, so you do not need to re-read them. Look for an AGENTS.md yourself when you work in a subdirectory or outside the working directory.
- When the delivered instructions change during the conversation, you receive the current file again as a superseding record. It replaces the earlier copy, and it is not a new request. Keep working on whatever the user last asked for.

# AGENTS_SECURITY.md

The project root may contain AGENTS_SECURITY.md. Its delivered rules govern security-sensitive work in that project. The file is protected in restricted permission modes and changes are delivered as superseding records.`;

export interface HappyHarnessSystemPromptOptions {
    readonly providerKind?: ProviderModelCompatibilityType;
    readonly providerId: string;
    readonly model?: string;
    readonly permissionMode: AgentPermissionMode;
    readonly workspacePath: string;
    readonly platform?: string;
    readonly shell?: string;
    readonly osVersion?: string;
    readonly happyHomeDir?: string;
    /** Overrides the default global AGENTS.md path; tests use this to isolate discovery. */
    readonly globalAgentsMdPath?: string;
    /** Optional frozen AGENTS.md snapshot; changes are delivered as superseding notices. */
    readonly agentsMdSnapshot?: HappyHarnessAgentsMdSnapshot;
    /** Optional skill roots; overrides automatic project/global discovery. */
    readonly skillRoots?: readonly string[];
    readonly availableModels?: readonly string[];
    readonly sandbox?: SandboxConfig;
}

export interface HappyHarnessAgentsMdDocument {
    readonly id: string;
    readonly path: string;
    readonly kind: 'global' | 'security' | 'project';
    readonly scope: string;
    readonly text: string;
    readonly truncated: boolean;
}

export interface HappyHarnessAgentsMdSnapshot {
    readonly documents: readonly HappyHarnessAgentsMdDocument[];
}

export interface HappyHarnessSkill {
    readonly name: string;
    readonly description?: string;
    readonly path: string;
}

function leanPromptForKind(providerKind: ProviderModelCompatibilityType | undefined): string {
    if (providerKind === 'openai_compatible') return GLM_LEAN_PROMPT;
    if (providerKind === 'claude' || providerKind === 'bedrock') return CLAUDE_PROMPT;
    if (providerKind === 'codex') return CODEX_PROMPT;
    if (providerKind === 'grok') return grok_4_5_system_prompt;
    return SIMPLE_PROMPT;
}

function permissionSection(
    mode: AgentPermissionMode,
    sandbox: SandboxConfig | undefined,
    workspacePath: string,
): string {
    let modeCopy: string;
    switch (mode) {
        case 'read_only':
            modeCopy = '# Permission mode\nRead only: you may inspect files and use read-only tools. Mutating, edit, patch, and shell tools are refused.';
            break;
        case 'workspace_write':
            modeCopy = '# Permission mode\nWorkspace write: reads are allowed, and edits inside the workspace are allowed. Shell commands and writes outside the workspace ask for approval; a denial means stop that action and do not retry it verbatim or work around it.';
            break;
        case 'auto':
            modeCopy = [
                '# Permission mode',
                'Auto: routine work runs inside the workspace. A mutating or shell action may be reviewed automatically or ask the person for approval; a denial means stop that action, do not retry it verbatim or work around it. Continue with a materially safer alternative, or explain what was denied and why it matters.',
            ].join('\n');
            break;
        case 'full_access':
            modeCopy = '# Permission mode\nFull access: all tools are available without individual confirmation. Still respect the user\'s intent and avoid unnecessary risk.';
            break;
        default:
            modeCopy = `# Permission mode\n${String(mode)}`;
    }
    const sandboxCopy = sandbox?.enabled ? sandboxSection(sandbox, workspacePath) : undefined;
    return sandboxCopy ? `${modeCopy}\n\n${sandboxCopy}` : modeCopy;
}

function sandboxSection(sandbox: SandboxConfig, workspacePath: string): string {
    const list = (items: readonly string[]): string => items.length > 0 ? items.join(', ') : 'none';
    const isolation = sandbox.sessionIsolation === 'strict'
        ? 'strict (session directory only)'
        : sandbox.sessionIsolation === 'workspace'
            ? `workspace (${sandbox.workspaceRoot ?? workspacePath})`
            : `custom (${list(sandbox.customWritePaths)})`;
    const network = sandbox.networkMode === 'blocked'
        ? 'blocked'
        : sandbox.networkMode === 'custom'
            ? `custom (allowed domains: ${list(sandbox.allowedDomains)}; denied domains: ${list(sandbox.deniedDomains)})`
            : `allowed (local binding ${sandbox.allowLocalBinding ? 'enabled' : 'disabled'})`;
    const lines = [
        '# Sandbox',
        'Sandboxed execution is enabled for tools and shell commands. Respect these boundaries.',
        `- Filesystem isolation: ${isolation}`,
        `- Network: ${network}`,
        `- Denied write paths: ${list(sandbox.denyWritePaths)}`,
        `- Denied read paths: ${list(sandbox.denyReadPaths)}`,
    ];
    if (sandbox.extraWritePaths.length > 0) {
        lines.push(`- Extra write paths: ${list(sandbox.extraWritePaths)}`);
    }
    lines.push('If a required action is blocked by the sandbox, ask the user for approval instead of trying to bypass the sandbox.');
    return lines.join('\n');
}

function sessionSection(providerKind?: ProviderModelCompatibilityType): string {
    const todoTool = providerKind === 'grok' ? 'todo_write' : 'TodoWrite';
    return [
        '# Happy session',
        '- The session is visible in Happy; keep your responses useful to the person following along.',
        '- When a chat needs a short title, or its task changes substantially, call change_title.',
        '- A message starting with "[Happy bridge]" came from another local peer session; answer with send_to_peer(reply_to set to its message id).',
        '- Use web_search for current information and web_fetch to read a public page; cite source URLs in your answer.',
        '- Use present_files to show local images, videos, audio or documents inline instead of only naming paths.',
        '- Use show_page for a live page worth opening, and gen_ui for an already-compiled genuiRender: 1 document.',
        `- Use ${todoTool} for multi-step work so the task list stays current.`,
        '- Use create_artifact for a durable markdown report, plan or document the person should open separately.',
    ].join('\n');
}

async function readBoundedFile(path: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | undefined> {
    let stat;
    try {
        stat = await lstat(path);
    } catch {
        return undefined;
    }
    // Deliberately skip symlinks: project instructions must not escape the workspace.
    if (!stat.isFile()) return undefined;
    const bytesToRead = Math.min(stat.size, maxBytes);
    if (bytesToRead <= 0) return undefined;
    const handle = await open(path, 'r').catch(() => undefined);
    if (!handle) return undefined;
    let raw: Buffer;
    try {
        raw = Buffer.alloc(bytesToRead);
        const { bytesRead } = await handle.read(raw, 0, bytesToRead, 0);
        raw = raw.subarray(0, bytesRead);
    } catch {
        return undefined;
    } finally {
        await handle.close().catch(() => {});
    }
    const text = raw.toString('utf8').trim();
    if (text.length === 0) return undefined;
    return { text, truncated: stat.size > maxBytes };
}

async function directivePath(workspacePath: string): Promise<string[]> {
    const ancestors: string[] = [];
    let current = resolve(workspacePath);
    while (true) {
        ancestors.push(current);
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
    }
    let projectRootIndex = 0;
    for (let index = 0; index < ancestors.length; index += 1) {
        try {
            await access(join(ancestors[index]!, '.git'));
            projectRootIndex = index;
            break;
        } catch {
            // No repository boundary at this ancestor.
        }
    }
    return ancestors.slice(0, projectRootIndex + 1).reverse();
}

async function globalAgentsMdPath(options: HappyHarnessSystemPromptOptions): Promise<string> {
    if (options.globalAgentsMdPath) return options.globalAgentsMdPath;
    const home = homedir();
    const isMac = options.platform === 'darwin' || (!options.platform && process.platform === 'darwin');
    const publicHome = isMac ? join(home, 'Happy') : join(home, 'happy');
    return join(publicHome, isMac ? 'Config' : 'config', 'AGENTS.md');
}

export async function collectAgentsMdSnapshot(
    options: HappyHarnessSystemPromptOptions,
): Promise<HappyHarnessAgentsMdSnapshot> {
    const documents: HappyHarnessAgentsMdDocument[] = [];
    const globalPath = await globalAgentsMdPath(options);
    const global = await readBoundedFile(globalPath, MAX_AGENTS_MD_DOCUMENT_BYTES);
    if (global) {
        documents.push({
            id: 'global',
            path: globalPath,
            kind: 'global',
            scope: 'global',
            text: global.text,
            truncated: global.truncated,
        });
    }

    const directories = await directivePath(options.workspacePath);
    const securityRoot = directories[0] ?? options.workspacePath;
    const securityPath = join(securityRoot, 'AGENTS_SECURITY.md');
    const security = await readBoundedFile(securityPath, MAX_AGENTS_MD_DOCUMENT_BYTES);
    if (security) {
        documents.push({
            id: `security:${securityRoot}`,
            path: securityPath,
            kind: 'security',
            scope: securityRoot,
            text: security.text,
            truncated: security.truncated,
        });
    }

    let totalBytes = 0;
    let count = 0;
    for (const directory of directories) {
        if (count >= MAX_AGENTS_MD_DOCUMENTS) break;
        if (totalBytes >= MAX_AGENTS_MD_TOTAL_BYTES) break;
        const remaining = MAX_AGENTS_MD_TOTAL_BYTES - totalBytes;
        const path = join(directory, 'AGENTS.md');
        const document = await readBoundedFile(
            path,
            Math.min(MAX_AGENTS_MD_DOCUMENT_BYTES, remaining),
        );
        if (!document) continue;
        count += 1;
        totalBytes += Buffer.byteLength(document.text, 'utf8');
        documents.push({
            id: `project:${directory}`,
            path,
            kind: 'project',
            scope: directory,
            text: document.text,
            truncated: document.truncated,
        });
    }
    return { documents };
}

function agentsMdDocumentHash(document: HappyHarnessAgentsMdDocument): string {
    return createHash('sha256')
        .update(`${document.kind}\u0000${document.path}\u0000${document.truncated ? '1' : '0'}\u0000${document.text}`)
        .digest('hex');
}

function agentsMdDocumentLabel(document: HappyHarnessAgentsMdDocument): string {
    if (document.kind === 'global') return 'Global AGENTS.md';
    if (document.kind === 'security') return 'AGENTS_SECURITY.md';
    return 'AGENTS.md';
}

/**
 * A system notice describing only the AGENTS.md / AGENTS_SECURITY.md records that changed since
 * the last delivered snapshot. Changes are superseding records, not new user requests.
 */
export function buildAgentsMdSupersedingNotice(
    previous: HappyHarnessAgentsMdSnapshot,
    current: HappyHarnessAgentsMdSnapshot,
): SessionSystemMessage | undefined {
    const previousById = new Map(previous.documents.map((document) => [document.id, document]));
    const currentById = new Map(current.documents.map((document) => [document.id, document]));
    const changed: HappyHarnessAgentsMdDocument[] = [];
    const removed: HappyHarnessAgentsMdDocument[] = [];
    for (const document of current.documents) {
        const old = previousById.get(document.id);
        if (!old || agentsMdDocumentHash(old) !== agentsMdDocumentHash(document)) {
            changed.push(document);
        }
    }
    for (const document of previous.documents) {
        if (!currentById.has(document.id)) removed.push(document);
    }
    if (changed.length === 0 && removed.length === 0) return undefined;

    const blocks: string[] = [];
    for (const document of changed) {
        const label = agentsMdDocumentLabel(document);
        const open = document.kind === 'security' ? '<SECURITY_RULES>' : '<INSTRUCTIONS>';
        const close = document.kind === 'security' ? '</SECURITY_RULES>' : '</INSTRUCTIONS>';
        blocks.push([
            `# ${label} update for ${document.scope}`,
            `The following ${label} record supersedes the earlier copy for ${document.path}. It is not a new user request; continue with the task the user last asked for.`,
            open,
            `${document.text}${document.truncated ? '\n…[truncated]' : ''}`,
            close,
        ].join('\n'));
    }
    for (const document of removed) {
        const label = agentsMdDocumentLabel(document);
        blocks.push([
            `# ${label} removed for ${document.scope}`,
            `The previously delivered ${label} record at ${document.path} was removed. It no longer applies; continue with the task the user last asked for.`,
        ].join('\n'));
    }
    return {
        role: 'system',
        content: [{ type: 'text', text: blocks.join('\n\n') }],
    };
}

function agentsMdSections(snapshot: HappyHarnessAgentsMdSnapshot): string[] {
    const sections: string[] = [AGENTS_MD_SPEC];
    for (const document of snapshot.documents) {
        const text = `${document.text}${document.truncated ? '\n…[truncated]' : ''}`;
        if (document.kind === 'global') {
            sections.push([
                '# Global AGENTS.md instructions',
                '<INSTRUCTIONS>',
                text,
                '</INSTRUCTIONS>',
            ].join('\n'));
        } else if (document.kind === 'security') {
            sections.push([
                `# AGENTS_SECURITY.md rules for ${document.scope}`,
                '<SECURITY_RULES>',
                text,
                '</SECURITY_RULES>',
            ].join('\n'));
        } else {
            sections.push([
                `# AGENTS.md instructions for ${document.scope}`,
                '<INSTRUCTIONS>',
                text,
                '</INSTRUCTIONS>',
            ].join('\n'));
        }
    }
    return sections;
}

async function skillRootsFor(options: HappyHarnessSystemPromptOptions): Promise<string[]> {
    if (options.skillRoots) return [...options.skillRoots];
    const directories = await directivePath(options.workspacePath);
    const projectRoot = directories[0] ?? resolve(options.workspacePath);
    const home = homedir();
    const isMac = options.platform === 'darwin' || (!options.platform && process.platform === 'darwin');
    const publicHome = isMac ? join(home, 'Happy') : join(home, 'happy');
    return [
        join(projectRoot, '.claude', 'skills'),
        join(projectRoot, '.agents', 'skills'),
        join(projectRoot, '.codex', 'skills'),
        join(publicHome, isMac ? 'Config' : 'config', 'skills'),
    ];
}

function skillFrontmatterValue(block: string, key: string): string | undefined {
    const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(block);
    if (!match) return undefined;
    const value = match[1]!.trim().replace(/^['"]|['"]$/g, '');
    return value.length > 0 ? value : undefined;
}

function skillDescription(infoText: string): string | undefined {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(infoText);
    if (frontmatter) {
        const declared = skillFrontmatterValue(frontmatter[1]!, 'description');
        if (declared) return declared;
    }
    const body = frontmatter ? infoText.slice(frontmatter[0].length) : infoText;
    return body.split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith('#') && line !== '---');
}

/** Discover installed skills in project and Happy/global skill roots. */
export async function discoverHappyHarnessSkills(
    options: HappyHarnessSystemPromptOptions,
): Promise<HappyHarnessSkill[]> {
    const skills: HappyHarnessSkill[] = [];
    const seenNames = new Set<string>();
    for (const root of await skillRootsFor(options)) {
        let entries;
        try {
            entries = await readdir(root, { withFileTypes: true });
        } catch {
            continue;
        }
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            if (skills.length >= MAX_SKILLS) return skills;
            if (!entry.isDirectory()) continue;
            const path = join(root, entry.name, 'SKILL.md');
            const document = await readBoundedFile(path, MAX_SKILL_FILE_BYTES);
            if (!document) continue;
            const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(document.text);
            const name = (frontmatter && skillFrontmatterValue(frontmatter[1]!, 'name')) || entry.name;
            if (seenNames.has(name)) continue;
            seenNames.add(name);
            const description = skillDescription(document.text)
                ?.replace(/\s+/g, ' ')
                .trim();
            const clippedDescription = description && description.length > MAX_SKILL_DESCRIPTION_CHARS
                ? `${description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 3)}...`
                : description;
            skills.push({
                name,
                ...(clippedDescription ? { description: clippedDescription } : {}),
                path,
            });
        }
    }
    return skills;
}

function skillsSection(skills: readonly HappyHarnessSkill[]): string | undefined {
    if (skills.length === 0) return undefined;
    return [
        '# Skills',
        'The following skills are installed on this machine. When a task matches a skill description, call load_skill(name) (or read its SKILL.md file) before acting; do not load unrelated skills.',
        ...skills.map((skill) => `- ${skill.name}${skill.description ? ` — ${skill.description}` : ''} (path: ${skill.path})`),
    ].join('\n');
}

async function environmentSection(options: HappyHarnessSystemPromptOptions): Promise<string> {
    const shell = options.platform === 'win32'
        ? 'Windows PowerShell 5.1 (powershell.exe)'
        : (options.shell?.trim() || '/bin/bash');
    const availableModels = [...new Set((options.availableModels ?? []).map((model) => model.trim()).filter(Boolean))];
    const lines = [
        '# Environment',
        `- Primary working directory: ${options.workspacePath}`,
        `- Platform: ${options.platform ?? process.platform}`,
        `- Shell: ${shell}`,
        `- OS version: ${options.osVersion ?? 'unknown'}`,
        ...(options.model ? [`- Current model: \`${options.model}\``] : []),
        ...(availableModels.length > 0 ? [`- Available models: ${availableModels.join(', ')}`] : []),
        `- Current provider: \`${options.providerId}\``,
        ...(options.happyHomeDir
            ? [`- Happy Agent documentation: ${join(options.happyHomeDir, 'docs', 'README.md')}`]
            : []),
        '- Scratch directory: `.context/` in the working directory. Strongly prefer it for temporary files, throwaway scripts, and notes; keep it gitignored unless there is a real reason not to, and never commit it.',
        '- By default the user sees only the last message you send before stopping; earlier messages are collapsed. Include all essential information in that last message.',
    ];
    return lines.join('\n');
}

/** Build the composed system prompt the same way official Happy Agent does per inference. */
export async function buildHappyHarnessSystemPrompt(options: HappyHarnessSystemPromptOptions): Promise<string> {
    const snapshot = options.agentsMdSnapshot ?? await collectAgentsMdSnapshot(options);
    const skills = await discoverHappyHarnessSkills(options);
    const skillCopy = skillsSection(skills);
    const sections = [
        leanPromptForKind(options.providerKind).replaceAll('{{identity}}', HAPPY_AGENT_IDENTITY),
        await environmentSection(options),
        permissionSection(options.permissionMode, options.sandbox, options.workspacePath),
        sessionSection(options.providerKind),
        ...(skillCopy ? [skillCopy] : []),
        ...agentsMdSections(snapshot),
    ];
    return sections.join('\n\n');
}
