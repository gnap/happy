import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright for the isolated dev loop.
 *
 * The web App and the local server are started by scripts/dev-loop.mjs; this config only drives
 * the browser. It deliberately does not reuse the production `playwright.config.ts`: that suite
 * has no auth and runs against :8081, while this one runs against a seeded local account.
 */
export default defineConfig({
    testDir: './e2e/dev-loop',
    fullyParallel: false,
    forbidOnly: !!process.env.CI,
    retries: 0,
    workers: 1,
    timeout: 120_000,
    expect: { timeout: 30_000 },
    reporter: [
        ['list'],
        ['html', { open: 'never', outputFolder: '../../.dev-loop/playwright-report' }],
    ],
    outputDir: '../../.dev-loop/playwright-results',
    use: {
        baseURL: process.env.HAPPY_DEV_LOOP_BASE_URL ?? 'http://127.0.0.1:8082',
        // The isolated vault lane runs a local self-signed relay; this only relaxes the test browser.
        ignoreHTTPSErrors: true,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
    },
    projects: [
        {
            name: 'chrome',
            // Use the machine's Chrome instead of requiring a Playwright browser download.
            use: { ...devices['Desktop Chrome'], channel: 'chrome' },
        },
    ],
});
