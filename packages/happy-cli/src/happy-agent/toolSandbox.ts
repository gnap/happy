import { resolve } from 'node:path';

import type { SandboxConfig } from '@/persistence';
import { buildSandboxRuntimeConfig } from '@/sandbox/config';
import { wrapCommand } from '@/sandbox/manager';

export interface HappyToolSandbox {
    wrapBash(command: string): Promise<string>;
    allowsRead(target: string): boolean;
    allowsWrite(target: string): boolean;
}

function normalizePath(pathValue: string): string {
    const normalized = resolve(pathValue);
    return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function matchPathPattern(pattern: string, target: string): boolean {
    const normalizedPattern = normalizePath(pattern);
    const normalizedTarget = normalizePath(target);
    if (!/[*?]/.test(normalizedPattern)) {
        return normalizedTarget === normalizedPattern
            || normalizedTarget.startsWith(`${normalizedPattern}/`);
    }
    const escaped = normalizedPattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\u0000/g, '.*')
        .replace(/\?/g, '[^/]');
    return new RegExp(`^${escaped}(?:/.*)?$`).test(normalizedTarget);
}

/**
 * Path-level enforcement for the in-process file tools plus bash command wrapping for the OS
 * sandbox. The agent process itself is not sandboxed because it also talks to Happy and the model
 * provider; the tools it exposes are what receive the sandbox boundary.
 */
export function createHappyToolSandbox(
    config: SandboxConfig,
    sessionPath: string,
    wrapBashCommand: (command: string) => Promise<string> = wrapCommand,
): HappyToolSandbox {
    const runtimeConfig = buildSandboxRuntimeConfig(config, sessionPath);
    const denyRead = runtimeConfig.filesystem?.denyRead ?? [];
    const allowWrite = runtimeConfig.filesystem?.allowWrite ?? [];
    const denyWrite = runtimeConfig.filesystem?.denyWrite ?? [];

    return {
        wrapBash: wrapBashCommand,
        allowsRead: (target) => !denyRead.some((pattern) => matchPathPattern(pattern, target)),
        allowsWrite: (target) => allowWrite.some((pattern) => matchPathPattern(pattern, target))
            && !denyWrite.some((pattern) => matchPathPattern(pattern, target)),
    };
}
