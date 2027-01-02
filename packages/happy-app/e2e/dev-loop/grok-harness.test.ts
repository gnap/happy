import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

test('profile editor offers Grok as a harness', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 1000 });
    await seedIsolatedAuth(context);
    await page.route('**/v1/account/settings', async (route) => {
        if (route.request().method() === 'POST') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
        } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
        }
    });

    await page.goto('/settings/profiles');
    await expect(page.getByTestId('profiles-add')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('profiles-add').click();
    await expect(page.getByTestId('profile-agent-picker')).toBeVisible();
    await page.getByTestId('profile-agent-picker').click();
    await expect(page.getByTestId('profile-choice-menu-grok')).toBeVisible();
    await screenshot(page, 'profile-agent-grok-option');
    await page.getByTestId('profile-choice-menu-grok').click();
    await expect(page.getByTestId('profile-agent-picker')).toContainText('Grok');
    await expect(page.getByTestId('grok-auth-method')).toBeVisible();
    await page.getByTestId('grok-auth-method').click();
    await expect(page.getByTestId('profile-choice-menu-account')).toBeVisible();
    await page.getByTestId('profile-choice-menu-account').click();
    await expect(page.getByTestId('grok-auth-method')).toContainText('Grok account');
    await expect(page.getByTestId('grok-sign-in')).toHaveCount(0);
    await expect(page.getByText('Sign in from the desktop app', { exact: false })).toBeVisible();
    await screenshot(page, 'profile-agent-grok-selected');
});

test('new session harness picker offers Grok', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 1000 });
    await seedIsolatedAuth(context);
    const worktreeId = fs.readFileSync(
        path.resolve(process.cwd(), '../../.dev-loop/happy-dev-project-worktree-id'),
        'utf8',
    ).trim();
    await page.goto(`/session/${encodeURIComponent(worktreeId)}`);
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    const add = page.getByTestId('worktree-new-chat');
    await expect(add).toBeVisible();
    await add.click({ delay: 600 });
    await expect(page.getByTestId('new-session-dialog')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('new-session-row-agent').click();
    await expect(page.getByTestId('new-session-target-menu')).toBeVisible();
    await expect(page.getByTestId('target-menu-grok')).toBeVisible();
    await screenshot(page, 'new-session-grok-option');
});
