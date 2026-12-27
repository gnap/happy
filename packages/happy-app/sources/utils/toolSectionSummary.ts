/**
 * Tool-run summary helpers, following upstream `ToolSections.kinds` /
 * `AgentToolSection`:
 *
 * - kinds are named by what the call did (Bash, Read, Explore, Edit ...),
 *   counted and sorted most frequent first, ties in first-run order;
 * - past four kinds, the first three are named and the rest counted;
 * - duration is omitted for a run under a second, then written `12s`,
 *   `3m 7s`, `2h 5m`.
 */
const KINDS_NAMED = 4;

function humanizeToolName(name: string): string {
    const spaced = name
        .replace(/[_-]+/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .trim();
    if (!spaced) return name;
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function toolSectionKindName(toolName: string): string {
    const lower = toolName.toLowerCase();
    if (/^(websearch|web_search|search|bedrock_web_search|claude_web_search|codex_web_search|gemini_web_search|grok_web_search|grok_x_search)$/.test(lower)) {
        return 'Searched';
    }
    if (/^(webfetch|web_fetch)$/.test(lower)) return 'Fetched';
    if (/stdin|terminal_?input|taskinput|^bashinput$|^send_command_input$/.test(lower)) return 'Typed';
    if (/^(wait|wait_until|wait_agent|wait_workflow|wait_for_workflow)$/.test(lower)) return 'Waited';
    if (/^(task|agent|create_agent|spawn_agent|create_subtask)$/.test(lower)) return 'Spawned';
    if (/(bash|exec|shell|terminal|command|run)/.test(lower)) return 'Bash';
    if (/(grep|find|glob|^ls$|list|search)/.test(lower)) return 'Explore';
    if (/(read|view|cat|open)/.test(lower)) return 'Read';
    if (/(write|edit|patch|update|apply)/.test(lower)) return 'Edit';
    return humanizeToolName(toolName);
}

export function toolSectionKinds(toolNames: readonly string[]): {
    kinds: Array<{ name: string; count: number }>;
    rest: number;
} {
    const counts = new Map<string, { count: number; first: number }>();
    toolNames.forEach((toolName, index) => {
        const name = toolSectionKindName(toolName);
        const existing = counts.get(name);
        if (existing) existing.count += 1;
        else counts.set(name, { count: 1, first: index });
    });
    const sorted = [...counts.entries()]
        .sort((left, right) => right[1].count - left[1].count || left[1].first - right[1].first)
        .map(([name, entry]) => ({ name, count: entry.count }));
    const named = sorted.length > KINDS_NAMED ? sorted.slice(0, KINDS_NAMED - 1) : sorted;
    const rest = sorted.slice(named.length).reduce((total, kind) => total + kind.count, 0);
    return { kinds: named, rest };
}

export function toolSectionDurationMs(tools: ReadonlyArray<{
    createdAt: number;
    startedAt?: number | null;
    completedAt?: number | null;
}>): number | undefined {
    if (tools.length === 0) return undefined;
    const starts = tools.map((tool) => tool.startedAt ?? tool.createdAt);
    const ends = tools.map((tool) => tool.completedAt ?? tool.createdAt);
    const start = Math.min(...starts);
    const end = Math.max(...ends);
    return end > start ? end - start : undefined;
}

export function formatToolSectionDuration(ms: number | undefined): string | undefined {
    if (ms === undefined) return undefined;
    const total = Math.max(0, Math.floor(ms / 1000));
    if (total < 1) return undefined;
    if (total < 60) return `${total}s`;
    if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
    return `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m`;
}
