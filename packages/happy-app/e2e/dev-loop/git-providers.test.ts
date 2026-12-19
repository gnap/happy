import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

test('settings exposes Git providers and the connection screen renders', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/settings');

    const githubRow = page.getByTestId('settings-git-provider-github');
    const bitbucketRow = page.getByTestId('settings-git-provider-bitbucket');
    await expect(githubRow).toBeVisible({ timeout: 60_000 });
    await expect(bitbucketRow).toBeVisible();
    // The server profile OAuth row must no longer be the new GitHub connection entry.
    await expect(page.getByText('Git Providers').first()).toBeVisible();

    const githubBox = await githubRow.boundingBox();
    const bitbucketBox = await bitbucketRow.boundingBox();
    expect(githubBox).not.toBeNull();
    expect(bitbucketBox).not.toBeNull();
    expect(Math.round(githubBox!.x)).toBe(Math.round(bitbucketBox!.x));
    expect(Math.round(githubBox!.width)).toBe(Math.round(bitbucketBox!.width));
    expect(bitbucketBox!.y).toBeGreaterThan(githubBox!.y);

    await githubRow.click();
    await expect(page.getByTestId('git-provider-github-status')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('git-provider-bitbucket-status')).toBeVisible();
    await expect(page.getByTestId('git-provider-github-connect-token')).toBeVisible();
    await expect(page.getByTestId('git-provider-bitbucket-connect')).toBeVisible();
    await expect(page.getByText(/Tokens are stored only in an end-to-end encrypted account document/i).first())
        .toBeVisible();

    const statusBox = await page.getByTestId('git-provider-github-status').boundingBox();
    expect(statusBox).not.toBeNull();
    expect(statusBox!.x).toBeGreaterThanOrEqual(0);
    await screenshot(page, 'git-providers');
});

test('a machine authorizes GitHub and Bitbucket with per-provider switches', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/git-authorization');

    const githubRow = page.getByTestId('machine-git-github');
    const bitbucketRow = page.getByTestId('machine-git-bitbucket');
    await expect(githubRow).toBeVisible({ timeout: 60_000 });
    await expect(bitbucketRow).toBeVisible();

    const githubBox = await githubRow.boundingBox();
    const bitbucketBox = await bitbucketRow.boundingBox();
    expect(githubBox).not.toBeNull();
    expect(bitbucketBox).not.toBeNull();
    expect(Math.round(githubBox!.x)).toBe(Math.round(bitbucketBox!.x));
    expect(Math.round(githubBox!.width)).toBe(Math.round(bitbucketBox!.width));
    expect(bitbucketBox!.y).toBeGreaterThan(githubBox!.y);

    const githubSwitch = page.getByTestId('machine-git-github-switch').locator('input');
    const bitbucketSwitch = page.getByTestId('machine-git-bitbucket-switch').locator('input');
    await expect(githubSwitch).toBeChecked();
    await expect(bitbucketSwitch).not.toBeChecked();

    await bitbucketSwitch.click();
    await expect(bitbucketSwitch).toBeChecked();
    await githubSwitch.click();
    await expect(githubSwitch).not.toBeChecked();

    await screenshot(page, 'machine-git-authorization');
});
