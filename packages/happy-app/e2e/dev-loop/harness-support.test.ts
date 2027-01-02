import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

/**
 * Composer feedback from the daemon's `getHarnessSupport` RPC.
 *
 * Opt in with HAPPY_DEV_LOOP_HARNESS_SUPPORT_MACHINE=<machineId> after starting a paired
 * isolated daemon (see "Dev daemon + a real session" in docs/dev-loop.md). The seeded Claude and
 * Antigravity profiles need no real model credentials: only the profile's provider family and the
 * daemon's compatibility evaluation are exercised.
 */
const MACHINE_ID = process.env.HAPPY_DEV_LOOP_HARNESS_SUPPORT_MACHINE;
const CLAUDE_PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const AGY_PROFILE_ID = '22222222-2222-4222-8222-222222222222';

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

const profiles = [
    {
        id: CLAUDE_PROFILE_ID,
        name: 'Claude Support Test',
        environmentVariables: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: 'token' }],
        compatibility: { claude: true, codex: false, cursor: false, gemini: false, agy: false },
    },
    {
        id: AGY_PROFILE_ID,
        name: 'Antigravity Support Test',
        environmentVariables: [{ name: 'AGY_AUTH_ACCOUNT_ID', value: 'user@example.test' }],
        compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
    },
];

test('composer explains harness/profile support from the daemon', async ({ context, page }) => {
    test.skip(!MACHINE_ID, 'set HAPPY_DEV_LOOP_HARNESS_SUPPORT_MACHINE to a paired dev-loop daemon machine id');
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(context);
    await page.addInitScript(({ profiles }) => {
        const key = 'mmkv.default\\settings';
        localStorage.setItem(key, JSON.stringify({
            settings: {
                profiles,
                experiments: true,
                lastUsedAgent: 'happy-agent',
                lastUsedProfile: '22222222-2222-4222-8222-222222222222',
            },
            version: 1,
        }));
    }, { profiles });
    // The account settings sync is not what this test drives; keep it from replacing the seeded
    // profiles when the App applies the local profile choice.
    await page.route('**/v1/account/settings', async (route) => {
        if (route.request().method() === 'POST') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
        } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
        }
    });

    await page.goto(`/new?machineId=${MACHINE_ID}&path=/tmp`);
    await expect(page.getByTestId('new-session-dialog')).toBeVisible({ timeout: 60_000 });
    const agentRow = page.getByTestId('new-session-row-agent');
    await expect(agentRow).toContainText('Happy');

    // The seeded Antigravity profile cannot run the Happy Agent harness; the launcher says why
    // instead of waiting for the spawn to fail.
    await expect(page.getByTestId('new-session-blocked')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('new-session-blocked')).toContainText(/antigravity harness/i);
    await screenshot(page, 'composer-harness-support-blocked');

    // The harness picker exposes happy-agent as available, no longer offers the removed
    // Cursor ACP branch, and groups unavailable harnesses under their own heading with a reason.
    await agentRow.click();
    await expect(page.getByTestId('new-session-target-menu')).toBeVisible();
    await expect(page.getByTestId('target-menu-happy-agent')).toBeEnabled();
    await expect(page.getByTestId('target-menu-claude')).toBeVisible();
    await expect(page.getByTestId('target-menu-codex')).toBeVisible();
    await expect(page.getByTestId('target-menu-cursor')).toBeVisible();
    await expect(page.getByTestId('target-menu-agy')).toBeVisible();
    await expect(page.getByTestId('target-menu-grok')).toBeVisible();
    await expect(page.getByTestId('target-menu-cursor-acp')).toHaveCount(0);
    await expect(page.getByText('Cursor ACP', { exact: true })).toHaveCount(0);
    const unavailableHarnesses = page.locator('[data-testid^="target-menu-"][aria-disabled="true"]');
    if (await unavailableHarnesses.count() > 0) {
        await expect(page.getByText('Not available on this machine', { exact: true })).toBeVisible();
    }
    await screenshot(page, 'composer-harness-support-menu');
    await page.getByTestId('target-menu-happy-agent').click();

    // The profile menu keeps the incompatible profile visible, disabled, and specific. Choosing
    // the Claude profile clears the block without reloading.
    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-profile').click();
    await expect(page.getByTestId('profile-section-available')).toHaveText('Available for this harness');
    await expect(page.getByTestId('profile-section-unavailable')).toHaveText('Not available for this harness');
    await expect(page.getByTestId(`profile-option-${AGY_PROFILE_ID}`)).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId(`profile-option-reason-${AGY_PROFILE_ID}`)).toContainText(/antigravity harness/i);
    await expect(page.getByTestId(`profile-option-${CLAUDE_PROFILE_ID}`)).toBeEnabled();
    await screenshot(page, 'composer-harness-support-profile-menu');

    await page.getByTestId(`profile-option-${CLAUDE_PROFILE_ID}`).click();
    await expect(page.getByTestId('new-session-blocked')).toHaveCount(0);
});
