import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

test.describe.configure({ mode: 'serial' });

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

test('the isolated account boots the App shell', async ({ context, page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await seedIsolatedAuth(context);
    await page.goto('/');

    // The isolated account may hold sessions (the dev daemon lane creates one), so this asserts
    // the authenticated shell and server connection rather than an empty list.
    await expect(page.getByText('Happy').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('connected').first()).toBeVisible();
    await screenshot(page, 'home');

    expect(pageErrors).toEqual([]);
});

test('the isolated context can open a dev page', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/timeline-demo');
    await expect(page.getByTestId('task-list-view')).toBeVisible({ timeout: 60_000 });
    await screenshot(page, 'timeline-demo');
});

test('the activity rail fixture keeps its sections in order', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/activity-rail-demo');

    await expect(page.getByText('Activity rail fixture')).toBeVisible({ timeout: 60_000 });
    const goal = page.getByText('Ship a vendor-only V79 graph', { exact: false });
    const task = page.getByText('Bake the vendor kernels', { exact: false });
    const subagent = page.getByText('Audit the V79 profile', { exact: false });
    await expect(goal).toBeVisible();
    await expect(task).toBeVisible();
    await expect(subagent).toBeVisible();

    const goalBox = await goal.boundingBox();
    const taskBox = await task.boundingBox();
    const subagentBox = await subagent.boundingBox();
    expect(goalBox).not.toBeNull();
    expect(taskBox).not.toBeNull();
    expect(subagentBox).not.toBeNull();
    expect(goalBox!.y).toBeLessThan(taskBox!.y);
    expect(taskBox!.y).toBeLessThan(subagentBox!.y);

    // The rail is a sidebar: fixed width, pinned to the right edge, independent of the centred
    // conversation column. This is the layout contract the fixture exists to protect.
    const rail = page.getByTestId('session-activity-rail');
    const railBox = await rail.boundingBox();
    expect(railBox).not.toBeNull();
    expect(Math.round(railBox!.width)).toBe(240);
    expect(Math.round(railBox!.x + railBox!.width)).toBe(1400);

    await screenshot(page, 'activity-rail-fixture');
});

test('the in-app test page keeps its layout', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/tests');

    await expect(page.getByTestId('dev-tests-screen')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Run All Tests')).toBeVisible();
    await expect(page.getByText('Test Suites', { exact: true })).toBeVisible();

    await screenshot(page, 'dev-tests');
});
