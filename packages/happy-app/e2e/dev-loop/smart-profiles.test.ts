import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { devLoopAccount, seedIsolatedAuth } from './auth';

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

const CLAUDE_WORK = '11111111-1111-4111-8111-111111111111';
const CLAUDE_PERSONAL = '22222222-2222-4222-8222-222222222222';
const CODEX_WORK = '33333333-3333-4333-8333-333333333333';

const profiles = [
    {
        id: CLAUDE_WORK,
        name: 'Claude Work',
        environmentVariables: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: 'work-token' }],
        compatibility: { claude: true, codex: false, cursor: false, gemini: false, agy: false },
    },
    {
        id: CLAUDE_PERSONAL,
        name: 'Claude Personal',
        environmentVariables: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: 'personal-token' }],
        compatibility: { claude: true, codex: false, cursor: false, gemini: false, agy: false },
    },
    {
        id: CODEX_WORK,
        name: 'Codex Work',
        environmentVariables: [{ name: 'CODEX_API_KEY', value: 'codex-token' }],
        compatibility: { claude: false, codex: true, cursor: false, gemini: false, agy: false },
    },
];

test('profiles settings no longer asks users to create Smart Profile groups', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 1000 });
    await seedIsolatedAuth(context);
    await page.addInitScript(({ profiles }) => {
        localStorage.setItem('mmkv.default\\settings', JSON.stringify({
            settings: { profiles },
            version: 1,
        }));
    }, { profiles });
    await page.route('**/v1/account/settings', async (route) => {
        if (route.request().method() === 'POST') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
        } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
        }
    });

    await page.goto('/settings/profiles');
    await expect(page.getByTestId('profiles-add')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Smart Profiles', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('smart-profiles-add')).toHaveCount(0);
    await screenshot(page, 'smart-profiles-settings-none');
});

test('composer lists and selects the built-in Smart Profile', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(context);
    await page.addInitScript(({ profiles }) => {
        localStorage.setItem('mmkv.default\\settings', JSON.stringify({
            settings: {
                profiles,
            },
            version: 1,
        }));
    }, { profiles });
    await page.route('**/v1/account/settings', async (route) => {
        if (route.request().method() === 'POST') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
        } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
        }
    });

    await page.goto('/dev/smart-profile');
    await expect(page.getByTestId('composer-model-selector')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-profile').click();
    await expect(page.getByTestId('profile-section-smart')).toHaveText('Smart Profiles');
    const smartOption = page.getByTestId('smart-profile-option-happy-smart:claude');
    await expect(smartOption).toContainText('Smart Profile');
    await screenshot(page, 'composer-smart-profile-menu');

    await smartOption.click();
    await expect(page.getByTestId('smart-profile-selection')).toHaveText('Profile: none · Smart: happy-smart:claude');
    await expect(page.getByTestId('composer-model-selector')).toContainText('Smart Profile');
    await expect(page.getByTestId('composer-model-selector')).not.toContainText('Claude Work');

    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-profile').click();
    const activeSmartOption = page.getByTestId('smart-profile-option-happy-smart:claude');
    await expect(activeSmartOption).toContainText('Claude Work');
    await expect(activeSmartOption).not.toContainText('Claude Personal');
    await expect(activeSmartOption).not.toContainText('(Current)');
    await page.getByTestId(`profile-option-${CLAUDE_WORK}`).click();
    await expect(page.getByTestId('smart-profile-selection')).toHaveText(`Profile: ${CLAUDE_WORK} · Smart: none`);
    await expect(page.getByTestId('composer-model-selector')).toContainText('Claude Work');

    // Adaptive Usage was a model-level routing mode; Smart Profile replaces it.
    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-model').click();
    await expect(page.getByTestId('model-option-opus')).toBeVisible();
    await expect(page.getByTestId('model-option-adaptiveUsage')).toHaveCount(0);
});


test('new session Smart Profile menu subtitle shows the current selection', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 1000 });
    await seedIsolatedAuth(context);
    const account = devLoopAccount();
    const accountMeta = JSON.parse(fs.readFileSync(process.env.HAPPY_DEV_LOOP_ACCOUNT!, 'utf8')) as { serverUrl: string };
    const machines = await (await fetch(`${accountMeta.serverUrl.replace(/\/+$/, '')}/v1/machines`, {
        headers: { Authorization: `Bearer ${account.token}` },
    })).json() as Array<{ id: string; active?: boolean }>;
    const machine = machines.find((candidate) => candidate.active);
    test.skip(!machine, 'dev-loop server has no active machine; start the isolated daemon');
    if (!machine) return;
    await page.route('**/v1/machines', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(machines) });
    });
    await page.addInitScript(({ profiles, lastUsedProfile }) => {
        localStorage.setItem('mmkv.default\\settings', JSON.stringify({
            settings: {
                profiles,
                lastUsedProfile,
                lastUsedAgent: 'claude',
            },
            version: 1,
        }));
    }, { profiles, lastUsedProfile: CLAUDE_WORK });
    await page.route('**/v1/account/settings', async (route) => {
        if (route.request().method() === 'POST') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
        } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
        }
    });

    await page.goto(`/new?machineId=${encodeURIComponent(machine.id)}`);
    await expect(page.getByTestId('composer-model-selector')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-profile').click();
    const smartOption = page.getByTestId('smart-profile-option-happy-smart:claude');
    await expect(smartOption).toBeVisible();
    await expect(smartOption).toContainText('Claude Work');
    await expect(smartOption).not.toContainText('Claude Personal');
    await smartOption.click();
    await expect(page.getByTestId('composer-model-selector')).toContainText('Smart Profile');
    await expect(page.getByTestId('composer-model-selector')).not.toContainText('Claude Work');

    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-profile').click();
    const activeSmartOption = page.getByTestId('smart-profile-option-happy-smart:claude');
    await expect(activeSmartOption).toContainText('Claude Work');
    await expect(activeSmartOption).not.toContainText('Claude Personal');
    await screenshot(page, 'new-session-smart-profile-current');
});
