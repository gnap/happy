import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

/**
 * The live Happy Agent lane: a real `happy-agent` session on the isolated daemon/server.
 *
 * Opt in with HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 after scripts/happy-agent-e2e.mjs spawns a
 * session. The default dev-loop suite must not need provider credentials or network access.
 */
const LIVE = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE === '1';
const SESSION_TEXT = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION ?? 'happy-agent-e2e';
const SESSION_ID = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION_ID;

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
    await composer.press('Enter');
}

test.describe('Happy Agent live', () => {
    test.skip(!LIVE, 'set HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 with a live happy-agent session');

    test('replies, handles a tool permission, and remembers it for the session', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await send(page, 'Reply with exactly: HAPPY-AGENT-E2E-OK');
        await expect(agentBlocks(page, 'HAPPY-AGENT-E2E-OK').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-reply');

        // A bash tool asks for permission in the default mode; choosing "for this tool" puts
        // the exact command in the session allowlist.
        await send(
            page,
            'Use the bash tool to run exactly `echo HAPPY-AGENT-ALLOWLIST-TEST` and then reply FIRST-TOOL-DONE.',
        );
        const allowForSession = page.getByText("Yes, don't ask again for this tool", { exact: true });
        await expect(allowForSession).toBeVisible({ timeout: 120_000 });
        await screenshot(page, 'happy-agent-live-permission');
        await allowForSession.click();
        await expect(agentBlocks(page, 'FIRST-TOOL-DONE').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });

        // The same exact command must now run without asking again. If it asks, the marker
        // never appears before the timeout, so this also covers the session allowlist.
        await send(
            page,
            'Use the bash tool to run exactly `echo HAPPY-AGENT-ALLOWLIST-TEST` again, then reply SECOND-TOOL-DONE.',
        );
        await expect(agentBlocks(page, 'SECOND-TOOL-DONE').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-allowlist');
    });

    test('runs tools without asking in Full Access mode', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await page.getByTestId('composer-permission').click();
        await page.getByTestId('composer-permission-menu').getByText('Full Access', { exact: true }).click();
        await expect(page.getByTestId('composer-permission')).toContainText('Full Access');

        await send(page, 'Use the bash tool to run exactly `echo HAPPY-AGENT-YOLO-OK` and then reply YOLO-DONE.');
        await expect(page.getByText("Yes, don't ask again for this tool", { exact: true })).toHaveCount(0);
        await expect(agentBlocks(page, 'YOLO-DONE').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-yolo');
    });

    test('delivers a non-image attachment to the model', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        const attachmentPath = '/tmp/happy-agent-live-attachment.txt';
        fs.writeFileSync(attachmentPath, 'HAPPY-ATTACHMENT-CONTENT-42');
        const chooserPromise = page.waitForEvent('filechooser');
        await page.getByTestId('composer-attach').click();
        await page.getByTestId('attach-files').click();
        const chooser = await chooserPromise;
        await chooser.setFiles(attachmentPath);
        await expect(page.getByText('happy-agent-live-attachment.txt')).toBeVisible({ timeout: 30_000 });

        await send(page, 'Read the attached file with the read_file tool and reply with the exact token it contains.');
        await expect(agentBlocks(page, 'HAPPY-ATTACHMENT-CONTENT-42').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-attachment');
    });

    test('asks a question through AskUserQuestion and returns the answer', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await send(
            page,
            'Use the AskUserQuestion tool to ask exactly "Which option should I pick?" with two options: "Alpha" and "Beta". After I answer, reply exactly PICKED=<the selected label>.',
        );
        await expect(page.getByText('Which option should I pick?').first()).toBeVisible({ timeout: 120_000 });
        await page.getByText('Alpha', { exact: true }).click();
        await page.getByText('Submit Answer', { exact: true }).click();
        await expect(agentBlocks(page, 'PICKED=Alpha').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-question');
    });

    test('stops a running turn', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await send(page, 'Write out the numbers from 1 to 5000, one per line. Then reply STOP-MARKER.');
        const action = page.getByTestId('composer-primary-action');
        await expect(page.getByTestId('composer-stop-glyph')).toBeVisible({ timeout: 60_000 });
        // The chat header title carries the live sheen for the whole foreground turn, not only
        // while the model is generating its first token.
        await expect.poll(async () => page.getByTestId('chat-title').evaluate((element) =>
            Array.from(element.querySelectorAll('*')).some((node) =>
                getComputedStyle(node).backgroundImage.includes('linear-gradient'),
            ),
        ), { timeout: 10_000 }).toBe(true);
        const box = await action.boundingBox();
        expect(box).not.toBeNull();
        await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(800);
        await page.mouse.up();
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 8_000 });
        await page.waitForTimeout(3_000);
        await expect(agentBlocks(page, 'STOP-MARKER')).toHaveCount(0);
        await screenshot(page, 'happy-agent-live-stop');
    });
});
