import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

/**
 * Real Happy Harness skills slash UI acceptance.
 *
 * Opt in with HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 after scripts/happy-agent-e2e.mjs spawns a real
 * happy-agent session on the isolated dev-loop daemon/server. The workspace carries the repo's
 * `.claude/skills/dev-loop`, and the daemon runs with a dataKey CLI credential so the App's LAN
 * Agent API channel is available.
 */
const LIVE = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE === '1';
const SESSION_ID = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION_ID;

test.describe.configure({ mode: 'serial' });

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

test.describe('Happy Harness real-session slash UI', () => {
    test.skip(!LIVE || !SESSION_ID, 'set HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 with a live happy-agent session');

    test('shows the installed skill, inserts it and sends read_skill', async ({ context, page }) => {
        test.setTimeout(240_000);
        await page.setViewportSize({ width: 700, height: 900 });
        await seedIsolatedAuth(context, { channelPriority: ['lan', 'server'] });
        await page.goto('/');

        const row = page.getByTestId(`session-row-${SESSION_ID}`);
        await expect(row).toBeVisible({ timeout: 60_000 });
        await row.click();

        const composer = page.getByPlaceholder('Type a message ...');
        await expect(composer).toBeVisible({ timeout: 60_000 });

        await composer.click();
        await composer.fill('/');
        const suggestion = page.getByTestId('command-suggestion-dev-loop');
        await expect(suggestion).toBeVisible({ timeout: 30_000 });
        await screenshot(page, 'happy-harness-slash-real-palette');

        await suggestion.click();
        await expect(composer).toHaveValue('/dev-loop ');
        await screenshot(page, 'happy-harness-slash-real-inserted');

        await composer.press('Enter');
        await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByText('MOCK_REPLY_OK', { exact: true }).last()).toBeVisible({ timeout: 120_000 });
        // Settled Happy Harness turns fold their tools behind the trace toggle.
        const traces = page.getByTestId('agent-turn-traces').last();
        await expect(traces).toBeVisible({ timeout: 30_000 });
        await traces.click();
        await expect(page.locator('[data-testid="happy-harness-tool-row"]').filter({ hasText: 'dev-loop' }).last())
            .toBeVisible({ timeout: 30_000 });
        await screenshot(page, 'happy-harness-slash-real-read');
    });
});
