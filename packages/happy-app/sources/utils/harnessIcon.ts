/**
 * The mark of each harness a session can run on. Shared by the avatar overlay and the chat-row
 * title so both use the same glyph for the same flavor.
 */
const HARNESS_ICONS: Record<string, { readonly icon: number; readonly tinted: boolean }> = {
    claude: { icon: require('@/assets/images/icon-claude.png'), tinted: false },
    codex: { icon: require('@/assets/images/icon-gpt.png'), tinted: true },
    cursor: { icon: require('@/assets/images/icon-cursor.png'), tinted: false },
    'cursor-acp': { icon: require('@/assets/images/icon-cursor.png'), tinted: false },
    'acp-cursor': { icon: require('@/assets/images/icon-cursor.png'), tinted: false },
    gemini: { icon: require('@/assets/images/icon-gemini.png'), tinted: false },
    // Antigravity is the Gemini-family harness.
    agy: { icon: require('@/assets/images/icon-gemini.png'), tinted: false },
    // The in-CLI Happy Agent harness wears Happy's own mark.
    'happy-agent': { icon: require('@/assets/images/logo-black.png'), tinted: true },
    happy: { icon: require('@/assets/images/logo-black.png'), tinted: true },
};

export type HarnessMark = {
    readonly icon: number;
    readonly tinted: boolean;
    readonly effectiveFlavor: string;
};

/** Missing flavor means Claude, the CLI's default harness; unknown flavors get no mark. */
export function harnessMark(flavor: string | null | undefined): HarnessMark | null {
    const effectiveFlavor = flavor || 'claude';
    const mark = HARNESS_ICONS[effectiveFlavor];
    if (!mark) return null;
    return { ...mark, effectiveFlavor };
}
