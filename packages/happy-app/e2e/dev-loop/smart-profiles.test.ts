import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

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

test('creates and orders a Smart Profile group in profile settings', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 1000 });
    await seedIsolatedAuth(context);
    await page.addInitScript(({ profiles }) => {
        localStorage.setItem('mmkv.default\\settings', JSON.stringify({
            settings: {
                profiles,
                smartProfiles: [],
            },
            version: 1,
        }));
    }, { profiles });
    // Keep the isolated account's server settings from replacing the seeded profiles.
    await page.route('**/v1/account/settings', async (route) => {
        if (route.request().method() === 'POST') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
        } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
        }
    });

    await page.goto('/settings/profiles');
    await expect(page.getByTestId('smart-profiles-add')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Smart Profiles', { exact: true })).toBeVisible();
    await expect(page.getByText('No Smart Profiles configured', { exact: true })).toBeVisible();
    await screenshot(page, 'smart-profiles-empty');

    await page.getByTestId('smart-profiles-add').click();
    const form = page.getByTestId('smart-profile-edit');
    await expect(form).toBeVisible();
    await page.getByTestId('smart-profile-name').fill('Claude subscriptions');

    // Claude harness only offers Claude profiles.
    await expect(page.getByTestId(`smart-profile-add-member-${CLAUDE_WORK}`)).toBeVisible();
    await expect(page.getByTestId(`smart-profile-add-member-${CLAUDE_PERSONAL}`)).toBeVisible();
    await expect(page.getByTestId(`smart-profile-add-member-${CODEX_WORK}`)).toHaveCount(0);

    await page.getByTestId(`smart-profile-add-member-${CLAUDE_WORK}`).click();
    await page.getByTestId(`smart-profile-add-member-${CLAUDE_PERSONAL}`).click();
    // Reorder so Personal has priority over Work.
    await page.getByTestId(`smart-profile-member-up-${CLAUDE_PERSONAL}`).click();
    await expect(form).toContainText('Claude Personal');
    await screenshot(page, 'smart-profiles-edit');
    await page.getByTestId('smart-profile-save').click();

    const row = page.locator('[data-testid^="smart-profile-item-"]').filter({ hasText: 'Claude subscriptions' });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Claude Personal → Claude Work');
    await screenshot(page, 'smart-profiles-list');

    // The group reopens with its priority order preserved.
    await row.click();
    await expect(form).toBeVisible();
    // Rows are rendered in priority order: Personal (no up enabled? up is visible for both, but
    // disabled on the first row), then Work.
    const personalRow = form.locator('[data-testid="smart-profile-member-up-' + CLAUDE_PERSONAL + '"]');
    const workRow = form.locator('[data-testid="smart-profile-member-up-' + CLAUDE_WORK + '"]');
    await expect(personalRow).toHaveAttribute('aria-disabled', 'true');
    await expect(workRow).toBeEnabled();
    await page.getByTestId('smart-profile-cancel').click();
});

test('composer lists and selects Smart Profile groups', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(context);
    await page.addInitScript(({ profiles }) => {
        localStorage.setItem('mmkv.default\\settings', JSON.stringify({
            settings: {
                profiles,
                smartProfiles: [{
                    id: 'group-1',
                    name: 'Claude subscriptions',
                    harness: 'claude',
                    memberProfileIds: [
                        '22222222-2222-4222-8222-222222222222',
                        '11111111-1111-4111-8111-111111111111',
                    ],
                    strategy: 'priority',
                    enabled: true,
                }],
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
    const groupOption = page.getByTestId('smart-profile-option-group-1');
    await expect(groupOption).toContainText('Claude subscriptions');
    await expect(groupOption).toContainText('Claude Personal → Claude Work');
    await screenshot(page, 'composer-smart-profile-menu');

    await groupOption.click();
    await expect(page.getByTestId('smart-profile-selection')).toHaveText('Profile: none · Smart: group-1');
    await expect(page.getByTestId('composer-model-selector')).toContainText('Claude subscriptions');

    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-profile').click();
    await page.getByTestId(`profile-option-${CLAUDE_WORK}`).click();
    await expect(page.getByTestId('smart-profile-selection')).toHaveText(`Profile: ${CLAUDE_WORK} · Smart: none`);
    await expect(page.getByTestId('composer-model-selector')).toContainText('Claude Work');
});
