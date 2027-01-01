import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { seedIsolatedAuth } from './auth';

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

test('composer lists provider accounts, Smart Profile and cross-family reset hint', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-provider');
    await expect(page.getByTestId('composer-model-selector')).toBeVisible({ timeout: 60_000 });

    await page.getByTestId('composer-model-selector').click();
    await expect(page.getByTestId('model-menu-provider')).toBeVisible();
    await expect(page.getByTestId('model-menu-profile')).toHaveCount(0);
    await page.getByTestId('model-menu-provider').click();

    await expect(page.getByTestId('provider-section-smart')).toHaveText('Smart Profiles');
    await expect(page.getByTestId('provider-section-available')).toHaveText('Available profiles');
    await expect(page.getByTestId('provider-section-unavailable')).toHaveText('Unavailable profiles');

    const smart = page.getByTestId('provider-option-happy-smart:claude');
    await expect(smart).toContainText('Smart Claude');
    await expect(smart).toContainText('Active: Claude Work');
    const codex = page.getByTestId('provider-option-happy-profile:codex-work');
    await expect(codex).toContainText('Codex Work');
    await expect(codex).toContainText('History is handed off; context resets');
    const broken = page.getByTestId('provider-option-happy-profile:broken');
    await expect(broken).toContainText('Broken Profile');
    await expect(broken).toContainText('Missing ANTHROPIC_API_KEY.');
    await screenshot(page, 'composer-provider-menu');

    await codex.click();
    await expect(page.getByTestId('happy-provider-selection')).toHaveText(
        'Provider: happy-profile:codex-work · Model: gpt-5.5',
    );
    await expect(page.getByTestId('composer-model-selector')).toContainText('Codex Work');
    await expect(page.getByTestId('composer-model-selector')).toContainText('Sol');

    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-provider').click();
    await expect(page.getByTestId('provider-option-subtitle-happy-profile:claude-work'))
        .toContainText('History is handed off; context resets');
    await page.getByTestId('provider-option-happy-smart:claude').click();
    await expect(page.getByTestId('happy-provider-selection')).toHaveText(
        'Provider: happy-smart:claude · Model: claude-sonnet-5',
    );
    await expect(page.getByTestId('composer-model-selector')).toContainText('Smart Claude');
    await expect(page.getByTestId('composer-model-selector')).not.toContainText('Claude Work');

    await page.getByTestId('composer-model-selector').click();
    await page.getByTestId('model-menu-provider').click();
    await expect(page.getByTestId('provider-option-happy-smart:claude')).toContainText('Active: Claude Work');
    await expect(page.getByTestId('provider-option-subtitle-happy-profile:claude-work'))
        .not.toContainText('History is handed off');
    await expect(page.getByTestId('provider-option-subtitle-happy-profile:codex-work'))
        .toContainText('History is handed off; context resets');
    await screenshot(page, 'composer-provider-smart-active');

    await page.getByTestId('provider-option-happy-profile:broken').click({ force: true });
    await expect(page.getByTestId('happy-provider-selection')).toHaveText(
        'Provider: happy-smart:claude · Model: claude-sonnet-5',
    );
});
