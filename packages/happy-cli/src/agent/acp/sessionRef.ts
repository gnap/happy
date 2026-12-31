import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type AcpSessionRef = {
    version: 1;
    agentName: string;
    sessionId: string;
};

function safeSessionKey(sessionTag: string): string {
    const safe = sessionTag.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'session';
    return safe;
}

export function acpSessionRefPath(happyHomeDir: string, sessionTag: string): string {
    return join(happyHomeDir, 'acp', `${safeSessionKey(sessionTag)}.json`);
}

/** The ACP session id persisted for a Happy session tag, if it still belongs to this agent. */
export function readAcpSessionRef(
    happyHomeDir: string,
    sessionTag: string,
    agentName: string,
): string | null {
    try {
        const path = acpSessionRefPath(happyHomeDir, sessionTag);
        if (!existsSync(path)) return null;
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AcpSessionRef>;
        if (parsed.version !== 1 || parsed.agentName !== agentName) return null;
        return typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
            ? parsed.sessionId.trim()
            : null;
    } catch {
        return null;
    }
}

export function writeAcpSessionRef(
    happyHomeDir: string,
    sessionTag: string,
    agentName: string,
    sessionId: string,
): void {
    try {
        const path = acpSessionRefPath(happyHomeDir, sessionTag);
        mkdirSync(join(happyHomeDir, 'acp'), { recursive: true });
        const ref: AcpSessionRef = { version: 1, agentName, sessionId };
        writeFileSync(path, JSON.stringify(ref), { mode: 0o600 });
    } catch {
        // Best-effort: losing the ref only costs a fresh backend session on the next restart.
    }
}

export function clearAcpSessionRef(happyHomeDir: string, sessionTag: string): void {
    try {
        const path = acpSessionRefPath(happyHomeDir, sessionTag);
        if (existsSync(path)) unlinkSync(path);
    } catch {
        // ignore
    }
}
