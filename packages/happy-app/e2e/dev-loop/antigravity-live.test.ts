import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

/**
 * The live Antigravity lane: a real `agy acp` session on the isolated daemon/server.
 *
 * Opt in with HAPPY_DEV_LOOP_AGY_LIVE=1 after scripts/antigravity-e2e.mjs (or manually)
 * spawns a session in /tmp/happy-agy-e2e. The default dev-loop suite must not need agy,
 * an API key or network access to the model.
 */
const LIVE = process.env.HAPPY_DEV_LOOP_AGY_LIVE === '1';
const SESSION_TEXT = process.env.HAPPY_DEV_LOOP_AGY_SESSION ?? 'happy-agy-e2e';
/** The first turn can rename the chat, so an id is the stable way back to the row. */
const SESSION_ID = process.env.HAPPY_DEV_LOOP_AGY_SESSION_ID;
/** Gemini 4 Neon can be quota-limited on the shared key; Flash is the stable live default. */
const MODEL_KEY = process.env.HAPPY_DEV_LOOP_AGY_MODEL ?? 'gemini-3.8-flash';
const MODEL_NAME = process.env.HAPPY_DEV_LOOP_AGY_MODEL_NAME ?? 'Gemini 3.8 Flash';

test.describe.configure({ mode: 'serial' });

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

async function openLiveSession(page: Page): Promise<void> {
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(page.context());
    await page.goto('/');
    const row = SESSION_ID
        ? page.getByTestId(`session-row-${SESSION_ID}`)
        : page
            .getByTestId('sessions-list')
            .locator('[data-testid^="session-row-"]')
            .filter({ hasText: SESSION_TEXT })
            .first();
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
}

/** Assistant output only: the user's own prompt also contains the markers. */
function agentBlocks(page: Page, text: string) {
    return page.locator('[data-testid^="agent-message-block-"]').filter({ hasText: text });
}

async function send(page: Page, text: string): Promise<void> {
    const composer = page.getByPlaceholder('Type a message ...');
    await composer.fill(text);
    // Enter is the composer's own send path; the primary action is also stop while a turn
    // runs, so a coordinate click there is ambiguous.
    await composer.press('Enter');
}

test.describe('Antigravity live', () => {
    test.skip(!LIVE, 'set HAPPY_DEV_LOOP_AGY_LIVE=1 with a live agy session');

    test('replies, calls a Happy MCP tool, and stops a turn', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        // Select the real model and the Happy-level yolo mode through the composer.
        const modelSelector = page.getByTestId('composer-model-selector');
        await modelSelector.click();
        await page.getByTestId('model-menu-model').click();
        await page.getByTestId(`model-option-${MODEL_KEY}`).click();
        await expect(modelSelector).toContainText(MODEL_NAME);

        await page.getByTestId('composer-permission').click();
        await page.getByText('YOLO', { exact: true }).click();
        await expect(page.getByTestId('composer-permission')).toContainText('YOLO');

        // A plain reply: the turn starts live and settles as completed.
        await send(page, 'Reply with exactly: OK');
        await expect(page.getByText('OK', { exact: true })).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'antigravity-live-reply');

        // The happy MCP server is passed to agy; change_title proves the tool round trip.
        await send(page, "Use the happy MCP tool change_title to rename this chat to 'Antigravity MCP E2E'. Then reply DONE.");
        await expect(page.getByText('DONE', { exact: true })).toBeVisible({ timeout: 180_000 });
        await expect(page.getByTestId('chat-title')).toContainText('Antigravity MCP E2E', { timeout: 60_000 });
        await screenshot(page, 'antigravity-live-mcp');

        // Stop is long-press only, like the native composer. A long generation keeps the turn
        // active for the press; the completion marker must never reach the assistant transcript.
        await send(page, 'Write out the numbers from 1 to 5000, one per line. Then reply STOP-MARKER.');
        const action = page.getByTestId('composer-primary-action');
        await expect(page.getByTestId('composer-stop-glyph')).toBeVisible({ timeout: 60_000 });
        const box = await action.boundingBox();
        expect(box).not.toBeNull();
        await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(800);
        await page.mouse.up();
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 8_000 });
        await page.waitForTimeout(3_000);
        await expect(agentBlocks(page, 'STOP-MARKER')).toHaveCount(0);
        await screenshot(page, 'antigravity-live-stop');
    });

    test('interrupts a running turn when a steering prompt arrives', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await page.getByTestId('composer-model-selector').click();
        await page.getByTestId('model-menu-model').click();
        await page.getByTestId(`model-option-${MODEL_KEY}`).click();
        await page.getByTestId('composer-permission').click();
        await page.getByText('YOLO', { exact: true }).click();

        // A long generation keeps the turn active while the steering prompt arrives.
        await send(page, 'Write out the numbers from 1 to 5000, one per line. Then reply OLD-MARKER.');
        await expect(page.getByTestId('composer-stop-glyph')).toBeVisible({ timeout: 60_000 });

        // The App marks a prompt sent while thinking as steering. ACP has no append-to-turn,
        // so the runner cancels this turn and runs the new prompt next.
        await send(page, 'Reply with exactly: STEER-OK');
        await expect(agentBlocks(page, 'STEER-OK').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await page.waitForTimeout(3_000);
        await expect(agentBlocks(page, 'OLD-MARKER')).toHaveCount(0);
        await screenshot(page, 'antigravity-live-steer');
    });
});
