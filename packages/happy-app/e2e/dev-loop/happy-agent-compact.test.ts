import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

/**
 * Real Happy Harness compaction UI acceptance.
 *
 * Opt in with HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 after scripts/happy-agent-e2e.mjs spawns a real
 * happy-agent session against a mock OpenAI-compatible provider. The provider reports a 950k
 * measured context for "prime context" and delays its summary so the running compaction row is
 * observable.
 */
const LIVE = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE === '1';
const SESSION_ID = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION_ID;

test.describe.configure({ mode: 'serial' });

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

async function openSession(page: Page): Promise<void> {
    const row = page.getByTestId(`session-row-${SESSION_ID}`);
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
}

test.describe('Happy Harness real-session compact UI', () => {
    test.skip(!LIVE || !SESSION_ID, 'set HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 with a live happy-agent session');

    test('runs /compact through the direct slash route and shows its activity row', async ({ context, page }) => {
        test.setTimeout(240_000);
        await page.setViewportSize({ width: 700, height: 900 });
        await seedIsolatedAuth(context, { channelPriority: ['lan', 'server'] });
        await page.goto('/');
        await openSession(page);

        const composer = page.getByPlaceholder('Type a message ...');
        await composer.click();
        await composer.fill('/');
        const suggestion = page.getByTestId('command-suggestion-compact');
        await expect(suggestion).toBeVisible({ timeout: 30_000 });
        await suggestion.click();
        await expect(composer).toHaveValue('');

        const compactionLabel = page.locator('[data-testid^="agent-compaction-"][data-testid$="-label"]').last();
        await expect(compactionLabel).toHaveText('Compacted context', { timeout: 60_000 });
        await expect(page.getByText('/compact', { exact: true })).toHaveCount(0);
        await screenshot(page, 'happy-harness-compact-manual-web');
    });

    test('auto-compacts before inference and echoes running then completed rows with the 1M window', async ({ context, page }) => {
        test.setTimeout(240_000);
        await page.setViewportSize({ width: 700, height: 900 });
        await seedIsolatedAuth(context, { channelPriority: ['lan', 'server'] });
        await page.goto('/');
        await openSession(page);

        const composer = page.getByPlaceholder('Type a message ...');
        await composer.click();
        await composer.fill('prime context');
        await composer.press('Enter');
        await expect(page.getByText('PRIMED_OK', { exact: true }).last()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByText('prime context', { exact: true })).toHaveCount(1);

        const meter = page.getByTestId('context-meter');
        await expect(meter).toBeVisible({ timeout: 30_000 });
        await meter.click();
        await expect(page.getByText('950K / 1.0M', { exact: true })).toBeVisible({ timeout: 10_000 });

        const labels = page.locator('[data-testid^="agent-compaction-"][data-testid$="-label"]');
        const beforeCount = await labels.count();

        await composer.click();
        await composer.fill('after compact');
        await composer.press('Enter');
        await expect(page.getByText('Compacting context', { exact: true }).last()).toBeVisible({ timeout: 30_000 });
        await screenshot(page, 'happy-harness-compact-running-web');
        await expect(labels).toHaveCount(beforeCount + 1, { timeout: 60_000 });
        await expect(page.getByText('Compacted context', { exact: true }).last()).toBeVisible({ timeout: 30_000 });
        await expect(page.getByText('AFTER_COMPACT_OK', { exact: true }).last()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByText('prime context', { exact: true })).toHaveCount(1);
        await expect(page.getByText('after compact', { exact: true })).toHaveCount(1);
        await screenshot(page, 'happy-harness-compact-auto-web');
    });
});
