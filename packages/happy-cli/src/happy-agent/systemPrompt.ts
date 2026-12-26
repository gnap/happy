import { access, lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { AgentPermissionMode } from '@slopus/happy-agent-base';
import type { ProviderModelCompatibilityType } from '@slopus/happy-providers';

const HAPPY_AGENT_IDENTITY = 'You are Happy Agent, built by Happy';

const MAX_AGENTS_MD_DOCUMENTS = 20;
const MAX_AGENTS_MD_DOCUMENT_BYTES = 256 * 1024;
const MAX_AGENTS_MD_TOTAL_BYTES = 512 * 1024;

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
}

function leanPromptForKind(providerKind: ProviderModelCompatibilityType | undefined): string {
    if (providerKind === 'openai_compatible') return GLM_LEAN_PROMPT;
    if (providerKind === 'claude' || providerKind === 'bedrock') return CLAUDE_PROMPT;
    return SIMPLE_PROMPT;
}

function permissionSection(mode: AgentPermissionMode): string {
    switch (mode) {
        case 'read_only':
            return '# Permission mode\nRead only: only read tools are available. Mutating and shell calls are refused.';
        case 'workspace_write':
            return '# Permission mode\nWorkspace write: edits inside the workspace are allowed; shell commands ask for approval.';
        case 'auto':
            return [
                '# Permission mode',
                'Auto: routine work runs inside the workspace. A mutating or shell action may be reviewed automatically or ask the person for approval; a denial means stop that action, do not retry it verbatim or work around it. Continue with a materially safer alternative, or explain what was denied and why it matters.',
            ].join('\n');
        case 'full_access':
            return '# Permission mode\nFull access: all tools are available. Still respect the user\'s intent and avoid unnecessary risk.';
        default:
            return `# Permission mode\n${String(mode)}`;
    }
}

function sessionSection(): string {
    return [
        '# Happy session',
        '- The session is visible in Happy; keep your responses useful to the person following along.',
        '- When a chat needs a short title, or its task changes substantially, call change_title.',
        '- A message starting with "[Happy bridge]" came from another local peer session; answer with send_to_peer(reply_to set to its message id).',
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

async function agentsMdSections(options: HappyHarnessSystemPromptOptions): Promise<string[]> {
    const sections: string[] = [AGENTS_MD_SPEC];
    const globalPath = await globalAgentsMdPath(options);
    const global = await readBoundedFile(globalPath, MAX_AGENTS_MD_DOCUMENT_BYTES);
    if (global) {
        sections.push([
            '# Global AGENTS.md instructions',
            '<INSTRUCTIONS>',
            global.text,
            '</INSTRUCTIONS>',
        ].join('\n'));
    }

    const directories = await directivePath(options.workspacePath);
    const securityRoot = directories[0] ?? options.workspacePath;
    const security = await readBoundedFile(join(securityRoot, 'AGENTS_SECURITY.md'), MAX_AGENTS_MD_DOCUMENT_BYTES);
    if (security) {
        sections.push([
            `# AGENTS_SECURITY.md rules for ${securityRoot}`,
            '<SECURITY_RULES>',
            security.text,
            '</SECURITY_RULES>',
        ].join('\n'));
    }

    let totalBytes = 0;
    let count = 0;
    for (const directory of directories) {
        if (count >= MAX_AGENTS_MD_DOCUMENTS) break;
        if (totalBytes >= MAX_AGENTS_MD_TOTAL_BYTES) break;
        const remaining = MAX_AGENTS_MD_TOTAL_BYTES - totalBytes;
        const document = await readBoundedFile(
            join(directory, 'AGENTS.md'),
            Math.min(MAX_AGENTS_MD_DOCUMENT_BYTES, remaining),
        );
        if (!document) continue;
        count += 1;
        totalBytes += Buffer.byteLength(document.text, 'utf8');
        sections.push([
            `# AGENTS.md instructions for ${directory}`,
            '<INSTRUCTIONS>',
            document.text,
            '</INSTRUCTIONS>',
        ].join('\n'));
    }
    return sections;
}

async function environmentSection(options: HappyHarnessSystemPromptOptions): Promise<string> {
    const shell = options.platform === 'win32'
        ? 'Windows PowerShell 5.1 (powershell.exe)'
        : (options.shell?.trim() || '/bin/bash');
    const lines = [
        '# Environment',
        `- Primary working directory: ${options.workspacePath}`,
        `- Platform: ${options.platform ?? process.platform}`,
        `- Shell: ${shell}`,
        `- OS version: ${options.osVersion ?? 'unknown'}`,
        ...(options.model ? [`- Current model: \`${options.model}\``] : []),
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
    const sections = [
        leanPromptForKind(options.providerKind).replaceAll('{{identity}}', HAPPY_AGENT_IDENTITY),
        await environmentSection(options),
        permissionSection(options.permissionMode),
        sessionSection(),
        ...(await agentsMdSections(options)),
    ];
    return sections.join('\n\n');
}
