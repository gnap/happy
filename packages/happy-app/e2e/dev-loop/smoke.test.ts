import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type ElementHandle, type Page } from '@playwright/test';
import nacl from 'tweetnacl';
import { devLoopAccount, seedIsolatedAuth } from './auth';

test.describe.configure({ mode: 'serial' });

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

/**
 * The seeded layout fixture, not simply the newest row.
 *
 * The isolated account may accumulate live sessions from the dev daemon lane; a test that
 * clicks the first row then asserts the fixture's path or summary fails as soon as one exists.
 */
function devSessionRow(page: Page) {
    return page
        .getByTestId('sessions-list')
        .locator('[data-testid^="session-row-"]')
        .filter({ hasText: 'happy-dev-session' })
        .first();
}

function cacheSessionRow(page: Page, tag: string) {
    return page
        .getByTestId('sessions-list')
        .locator('[data-testid^="session-row-"]')
        .filter({ hasText: tag })
        .first();
}

async function openCacheSession(page: Page, tag: string): Promise<string> {
    const row = cacheSessionRow(page, tag);
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    const url = new URL(page.url());
    return decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '');
}

/**
 * What IndexedDB holds for a session, read the same way the web cache does: the message count
 * and the local coverage edge that makes cache-first paging possible.
 */
async function cachedState(page: Page, sessionId: string): Promise<{ count: number; coverage: number }> {
    return page.evaluate((id) => new Promise<{ count: number; coverage: number }>((resolve, reject) => {
        const open = indexedDB.open('happy_message_cache');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains('session_messages')) {
                resolve({ count: 0, coverage: 0 });
                return;
            }
            const tx = db.transaction(['session_messages', 'session_cache'], 'readonly');
            const messagesRequest = tx.objectStore('session_messages').get(id);
            const cacheRequest = tx.objectStore('session_cache').get(id);
            tx.onerror = () => reject(tx.error);
            tx.oncomplete = () => {
                const messages = (messagesRequest.result as { messages?: string[] } | undefined)?.messages;
                const cache = cacheRequest.result as { coverageOldestCreatedAt?: number } | undefined;
                resolve({
                    count: messages?.length ?? 0,
                    coverage: cache?.coverageOldestCreatedAt ?? 0,
                });
            };
        };
    }), sessionId);
}

/** Scrolls the inverted transcript toward older messages, as a wheel gesture would. */
async function scrollChatToOlder(page: Page, rounds = 1): Promise<void> {
    const list = page.getByTestId('chat-list');
    for (let i = 0; i < rounds; i += 1) {
        await list.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
        });
        await page.waitForTimeout(1_200);
    }
}

/** Scrolls until a message is mounted, without assuming how many pages that takes. */
async function scrollUntilMounted(page: Page, text: string, rounds = 8): Promise<void> {
    const list = page.getByTestId('chat-list');
    for (let i = 0; i < rounds; i += 1) {
        if (await page.getByText(text, { exact: true }).count() > 0) return;
        await list.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
        });
        await page.waitForTimeout(1_200);
    }
}


test('the restore screens use the native centred QR and secret-key layouts', async ({ page }) => {
    // No seeded auth: these are the logged-out surfaces.
    await page.goto('/restore');
    await expect(page.getByTestId('restore-qr')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('restore-qr-code')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Scan this code with your other phone.')).toBeVisible();
    await expect(page.getByText(/Happy › Settings › Account › Link New Device/)).toBeVisible();
    const qrBox = await page.getByTestId('restore-qr').boundingBox();
    expect(qrBox).not.toBeNull();
    expect(Math.round(qrBox!.width)).toBe(284);
    expect(Math.round(qrBox!.height)).toBe(284);
    await screenshot(page, 'restore-qr');

    await page.getByTestId('restore-with-secret-key').click();
    await expect(page.getByTestId('restore-secret-input')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Enter your secret key to restore access to your account.')).toBeVisible();
    const inputBox = await page.getByTestId('restore-secret-input').boundingBox();
    expect(inputBox).not.toBeNull();
    expect(Math.round(inputBox!.height)).toBeGreaterThanOrEqual(120);
    await screenshot(page, 'restore-secret-key');
});


test('the text-selection screen is a selectable hairline card', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await context.addInitScript(() => {
        localStorage.setItem(
            'mmkv.default\\temp_text_selection_test',
            'The quick brown fox jumps over the lazy dog.',
        );
    });
    await page.goto('/text-selection?textId=selection_test');
    await expect(page.getByTestId('text-selection-card')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('The quick brown fox jumps over the lazy dog.')).toBeVisible();
    const sidebarBox = await page.getByTestId('sidebar').boundingBox();
    const contentBox = await page.getByTestId('desktop-content-card').boundingBox();
    const cardBox = await page.getByTestId('text-selection-card').boundingBox();
    expect(sidebarBox).not.toBeNull();
    expect(contentBox).not.toBeNull();
    expect(cardBox).not.toBeNull();
    // Shell: 288 flush sidebar; workspace card inset 8 on the top/right/bottom.
    expect(Math.round(sidebarBox!.x)).toBe(0);
    expect(Math.round(sidebarBox!.width)).toBe(288);
    expect(Math.round(contentBox!.x)).toBe(Math.round(sidebarBox!.x + sidebarBox!.width));
    expect(Math.round(contentBox!.y)).toBe(8);
    expect(Math.round(cardBox!.x)).toBe(Math.round(contentBox!.x) + 16);
    expect(Math.round(cardBox!.width)).toBe(Math.round(contentBox!.width) - 32);
    await expect(page.getByTestId('text-selection-copy')).toBeVisible();
    await screenshot(page, 'text-selection');
});


test('the connect Claude page shows the CLI command in an iOS card', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/settings/connect/claude');
    const card = page.getByTestId('connect-claude-card');
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Run this command in your terminal:')).toBeVisible();
    await expect(page.getByText(/happy connect claude/)).toBeVisible();
    await expect(page.getByTestId('connect-claude-copy')).toBeVisible();
    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(300);
    expect(Math.round(box!.height)).toBeGreaterThan(50);
    await screenshot(page, 'connect-claude');
});

test('the isolated account boots the App shell', async ({ context, page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await seedIsolatedAuth(context);
    await page.goto('/');

    // The isolated account may hold sessions (the dev daemon lane creates one), so this asserts
    // the authenticated shell and server connection rather than an empty list.
    await expect(page.getByText('Happy').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('sidebar')).toBeVisible();
    await screenshot(page, 'home');

    expect(pageErrors).toEqual([]);
});

test('network diagnostics exposes agent stream health', async ({ context, page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await seedIsolatedAuth(context);
    await page.goto('/dev/network');

    await expect(page.getByTestId('dev-network-diagnostics')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Agent SSE streams', { exact: true })).toBeVisible();
    await expect(page.getByText('Agent API streams', { exact: true })).toBeVisible();
    await expect(page.getByText('AgentWire streams', { exact: true })).toBeVisible();
    await screenshot(page, 'network-diagnostics');
    expect(pageErrors).toEqual([]);
});

test('the sidebar session row keeps the desktop rhythm', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');

    const list = page.getByTestId('sessions-list');
    const row = devSessionRow(page);
    await expect(row).toBeVisible({ timeout: 60_000 });

    const listBox = await list.boundingBox();
    const rowBox = await row.boundingBox();
    expect(listBox).not.toBeNull();
    expect(rowBox).not.toBeNull();
    // The desktop sidebar insets its rows 8px; the row is compact, not a card.
    expect(Math.round(rowBox!.x - listBox!.x)).toBe(8);
    expect(Math.round(rowBox!.width)).toBeGreaterThanOrEqual(Math.round(listBox!.width) - 17);

    const title = row.getByText('happy-dev-session', { exact: true });
    await expect(title).toBeVisible();
    const titleBox = await title.boundingBox();
    expect(titleBox).not.toBeNull();
    // 10px row padding + 22px avatar + 8px gap, inside the 8px row inset.
    expect(Math.round(titleBox!.x - rowBox!.x)).toBe(40);
    expect(
        await title.evaluate((element) => getComputedStyle(element).fontSize),
    ).toBe('13px');

    await screenshot(page, 'home-flat');
});

test('archived sessions stay visible in a labelled section at the end', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');

    const list = page.getByTestId('sessions-list');
    await expect(list).toBeVisible({ timeout: 60_000 });
    const archivedRow = list
        .locator('[data-testid^="session-row-"]')
        .filter({ hasText: 'happy-dev-archived' });
    const header = page.getByTestId('archive-header');
    for (let i = 0; i < 8 && await header.count() === 0; i += 1) {
        await list.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
        });
        await page.waitForTimeout(300);
    }
    await expect(header).toBeVisible({ timeout: 30_000 });
    await expect(header).toContainText('Archived');
    await expect(archivedRow).toBeVisible();
    await expect(archivedRow).toContainText('Archived');
    // The archived section comes after the live rows in the same list.
    const archivedAfterLive = await list.evaluate((element) => {
        const archived = [...element.querySelectorAll('[data-testid^="session-row-"]')]
            .find((row) => (row.textContent ?? '').includes('happy-dev-archived'));
        const live = [...element.querySelectorAll('[data-testid^="session-row-"]')]
            .find((row) => (row.textContent ?? '').includes('happy-dev-session'));
        if (!archived || !live) return false;
        return Boolean(live.compareDocumentPosition(archived) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(archivedAfterLive).toBe(true);
    await screenshot(page, 'home-archive');
});

test('a session with unseen history wears the blue dot until opened', async ({ context, page }) => {
    const fixtureDir = path.dirname(process.env.HAPPY_DEV_LOOP_ACCOUNT!);
    const sessionId = fs.readFileSync(path.join(fixtureDir, 'happy-dev-session-id'), 'utf8').trim();
    await seedIsolatedAuth(context);
    await context.addInitScript((id) => {
        localStorage.setItem('mmkv.default\\session-unread', JSON.stringify({ [id]: true }));
    }, sessionId);
    await page.goto('/');
    const row = page.getByTestId(`session-row-${sessionId}`);
    await expect(row).toBeVisible({ timeout: 60_000 });
    const dot = page.getByTestId(`session-unread-${sessionId}`);
    await expect(dot).toBeVisible();
    const dotStyle = await dot.evaluate((element) => {
        const style = getComputedStyle(element);
        return { width: style.width, height: style.height, radius: style.borderRadius, background: style.backgroundColor };
    });
    expect(dotStyle).toEqual({ width: '8px', height: '8px', radius: '4px', background: 'rgb(43, 172, 204)' });
    await screenshot(page, 'home-unread-dot');

    await row.click();
    await expect(page.getByTestId('chat-list')).toBeVisible({ timeout: 60_000 });
    await page.goBack();
    await expect(page.getByTestId(`session-row-${sessionId}`)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId(`session-unread-${sessionId}`)).toHaveCount(0);
});

test('a running chat shimmers its title in the chats list', async ({ context, page }) => {
    const fixtureDir = path.dirname(process.env.HAPPY_DEV_LOOP_ACCOUNT!);
    const sessionId = fs.readFileSync(path.join(fixtureDir, 'happy-dev-session-id'), 'utf8').trim();
    await seedIsolatedAuth(context);
    await page.route('**/v2/sessions*', async (route) => {
        const response = await route.fetch();
        const data = await response.json() as { sessions?: Array<Record<string, unknown>> };
        for (const session of data.sessions ?? []) {
            if (session.id === sessionId) {
                session.thinking = true;
                session.thinkingAt = Date.now();
                session.active = true;
            }
        }
        const headers = { ...response.headers() };
        delete headers['content-encoding'];
        delete headers['content-length'];
        await route.fulfill({ status: response.status(), headers, body: JSON.stringify(data) });
    });
    await page.goto('/');
    const row = page.getByTestId(`session-row-${sessionId}`);
    await expect(row).toBeVisible({ timeout: 60_000 });
    const title = row.getByText('happy-dev-session', { exact: true }).first();
    await expect(title).toBeVisible();
    await expect.poll(async () => title.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.backgroundImage.includes('linear-gradient') && element.getAnimations().length > 0;
    }), { timeout: 30_000 }).toBe(true);
    await screenshot(page, 'home-running-shimmer');
});

test('the home list can group by project or stay flat', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/settings/appearance');
    const grouping = page.getByTestId('settings-appearance-grouping');
    await expect(grouping).toBeVisible({ timeout: 60_000 });
    // Project grouping is the default: the seeded project has its own header.
    await expect(grouping).toContainText('Group by project');
    await page.goto('/');
    const projectHeader = page.getByTestId('project-group-~/happy-dev-project').first();
    await expect(projectHeader).toBeVisible({ timeout: 60_000 });

    // Flat keeps the rows but folds the project and machine lines away.
    await page.goto('/settings/appearance');
    await grouping.click();
    await expect(grouping).toContainText('Flat list');
    await page.goto('/');
    await expect(projectHeader).toHaveCount(0);

    await page.goto('/settings/appearance');
    await grouping.click();
    await page.goto('/');
    await expect(projectHeader).toBeVisible({ timeout: 60_000 });
    await screenshot(page, 'home-project-grouping');
});

test('the home list sticks project headers instead of the row above them', async ({ context, page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await seedIsolatedAuth(context);
    await page.goto('/');

    const list = page.getByTestId('sessions-list');
    await expect(list).toBeVisible({ timeout: 60_000 });
    const projectHeader = page.getByTestId('project-group-~/happy-dev-project').first();
    await expect(projectHeader).toBeVisible({ timeout: 60_000 });

    const hasStickyAncestor = async (locator: ReturnType<Page['getByTestId']>) =>
        await locator.evaluate((element) => {
            let node: HTMLElement | null = element as HTMLElement;
            while (node && node !== document.body) {
                if (getComputedStyle(node).position === 'sticky') return true;
                node = node.parentElement;
            }
            return false;
        });

    // FlatList's ListHeaderComponent shifts every sticky index by one; without that offset the
    // row before each project header becomes sticky and the header itself scrolls away.
    expect(await hasStickyAncestor(projectHeader)).toBe(true);
    const stickySessionRows = await list.locator('[data-testid^="session-row-"]').evaluateAll((rows) =>
        rows.filter((row) => {
            let node: HTMLElement | null = row as HTMLElement;
            while (node && node !== document.body) {
                if (getComputedStyle(node).position === 'sticky') return true;
                node = node.parentElement;
            }
            return false;
        }).length);
    expect(stickySessionRows).toBe(0);
});

test('a checkout folds its chats and switches them from the tab strip', async ({ context, page }) => {
    const fixtureDir = path.dirname(process.env.HAPPY_DEV_LOOP_ACCOUNT!);
    const readId = (name: string) => fs.readFileSync(path.join(fixtureDir, name), 'utf8').trim();
    const mainId = readId('happy-dev-project-id');
    const chat2Id = readId('happy-dev-project-chat-2-id');
    const chat3Id = readId('happy-dev-project-chat-3-id');
    const worktreeId = readId('happy-dev-project-worktree-id');

    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/');

    const list = page.getByTestId('sessions-list');
    const projectGroup = page.getByTestId('project-group-~/happy-dev-project').first();
    await expect(projectGroup).toBeVisible({ timeout: 60_000 });

    // Two chats in the same directory fold into one sidebar row under the
    // project's existing header; the worktree checkout stays its own row.
    const checkoutIds = [mainId, chat2Id, chat3Id];
    await expect.poll(async () => {
        let count = 0;
        for (const id of checkoutIds) count += await page.getByTestId(`session-row-${id}`).count();
        return count;
    }).toBe(1);
    await expect(page.getByTestId(`session-row-${worktreeId}`)).toBeVisible();

    let foldedId = mainId;
    for (const id of checkoutIds) {
        if (await page.getByTestId(`session-row-${id}`).count() > 0) foldedId = id;
    }
    await page.getByTestId(`session-row-${foldedId}`).click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    // Grouped by project the header bubble names the checkout's branch, not the chat — the
    // chat's own name lives on its tab.
    await expect(page.getByTestId('chat-title')).toContainText('main');
    const firstId = decodeURIComponent(new URL(page.url()).pathname.split('/').filter(Boolean).pop() ?? '');

    const tabs = page.getByTestId('worktree-tabs');
    await expect(tabs).toBeVisible();
    const tabIds = await tabs
        .locator('[data-testid^="worktree-tab-"]')
        .evaluateAll((elements) => elements.map((element) => (element.getAttribute('data-testid') ?? '').replace('worktree-tab-', '')));
    expect(tabIds).toEqual(expect.arrayContaining(checkoutIds));
    expect(tabIds).toContain(firstId);
    await expect(page.getByTestId(`worktree-tab-${firstId}`)).toHaveAttribute('aria-selected', 'true');
    // The harness mark belongs on the floating chat tab's title, not the session row.
    await expect(page.getByTestId(`worktree-tab-harness-${firstId}`)).toBeVisible();

    const secondId = checkoutIds.find((id) => id !== firstId)!;
    // Long-pressing a tab offers Archive Session in the shared action menu without switching to it.
    await page.getByTestId(`worktree-tab-${secondId}`).click({ delay: 600 });
    const actionMenu = page.getByTestId('checkout-tab-action-menu');
    await expect(actionMenu).toBeVisible();
    await expect(page.getByTestId('checkout-tab-action-menu-archive')).toContainText('Archive Session');
    await screenshot(page, 'chat-tabs-long-press');
    await page.getByTestId('checkout-tab-action-menu-backdrop').click({ position: { x: 4, y: 4 } });
    await expect(actionMenu).toHaveCount(0);
    expect(decodeURIComponent(new URL(page.url()).pathname.split('/').filter(Boolean).pop() ?? '')).toBe(firstId);

    await page.getByTestId(`worktree-tab-${secondId}`).click();
    await expect.poll(() => decodeURIComponent(new URL(page.url()).pathname.split('/').filter(Boolean).pop() ?? '')).toBe(secondId);
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible();
    await expect(tabs).toBeVisible();
    await expect(page.getByTestId(`worktree-tab-${secondId}`)).toHaveAttribute('aria-selected', 'true');
    await screenshot(page, 'chat-tabs');

    // A single-chat checkout keeps the floating strip for its `+` new-chat control.
    await page.getByTestId(`session-row-${worktreeId}`).click();
    await expect.poll(() => decodeURIComponent(new URL(page.url()).pathname.split('/').filter(Boolean).pop() ?? '')).toBe(worktreeId);
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('worktree-tabs')).toBeVisible();
    await expect(page.getByTestId('chat-title')).toContainText('feature');

    // Long press on `+` opens the full composer, prefilled from this chat's directory.
    const add = page.getByTestId('worktree-new-chat');
    await expect(add).toBeVisible();
    await add.click({ delay: 600 });
    await expect(page.getByTestId('new-session-dialog')).toBeVisible({ timeout: 60_000 });
    const dialog = page.getByTestId('new-session-dialog');
    await expect(dialog.getByTestId('new-session-row-path')).toContainText('happy-dev-project/.dev/worktree/feature');
    await expect(dialog.getByTestId('new-session-row-agent')).toContainText('Claude');
    await expect(dialog.getByTestId('new-session-row-sandbox')).toContainText('Strict');
    await expect(dialog.getByTestId('composer-model-selector')).toContainText('DeepSeek (Reasoner)');
    await expect(dialog.getByTestId('composer-model-selector')).toContainText('Sonnet');
    await expect(dialog.getByTestId('composer-permission')).toContainText('Accept Edits');
    void list;
});

test('the checkout tab strip shows a pending sibling placeholder', async ({ context, page }) => {
    await page.setViewportSize({ width: 1200, height: 700 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/checkout-tabs');

    await expect(page.getByTestId('checkout-tabs-fixture')).toBeVisible({ timeout: 60_000 });
    const pending = page.getByTestId('worktree-tab-pending');
    await expect(pending).toBeVisible();
    await expect(pending).toContainText('Starting session...');

    const selectedTab = page.getByTestId('worktree-tab-demo-chat-b');
    const tabBox = await selectedTab.boundingBox();
    const pendingBox = await pending.boundingBox();
    expect(tabBox).not.toBeNull();
    expect(pendingBox).not.toBeNull();
    // The placeholder is appended as the newest tab, to the right of the current chat.
    expect(pendingBox!.x).toBeGreaterThan(tabBox!.x);

    // A tab whose chat has a foreground turn carries the sheen; a resting tab does not.
    const workingTitle = page.getByTestId('worktree-tab-title-demo-chat-a');
    const restingTitle = page.getByTestId('worktree-tab-title-demo-chat-b');
    await expect(workingTitle).toBeVisible();
    await expect(restingTitle).toBeVisible();
    await expect.poll(async () => workingTitle.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.backgroundImage.includes('linear-gradient') && element.getAnimations().length > 0;
    })).toBe(true);
    expect(await restingTitle.evaluate((element) => getComputedStyle(element).backgroundImage)).not.toContain('linear-gradient');
    await screenshot(page, 'checkout-tabs-pending');
});

test('the desktop sidebars are resizable', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/');

    const sidebar = page.getByTestId('sidebar');
    await expect(sidebar).toBeVisible({ timeout: 60_000 });
    const sidebarBefore = await sidebar.boundingBox();
    expect(sidebarBefore).not.toBeNull();

    const sidebarHandle = page.getByTestId('sidebar-resize');
    const sidebarHandleBox = await sidebarHandle.boundingBox();
    expect(sidebarHandleBox).not.toBeNull();
    const sx = sidebarHandleBox!.x + sidebarHandleBox!.width / 2;
    const sy = sidebarHandleBox!.y + 200;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 100, sy, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await sidebar.boundingBox())?.width ?? 0).toBeGreaterThan(sidebarBefore!.width + 10);

    await devSessionRow(page).click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    // The right sidebar is shown by default on the desktop shell.
    await page.waitForTimeout(300);
    const rail = page.getByTestId('session-activity-rail');
    await expect(rail).toBeVisible();
    const railBefore = await rail.boundingBox();
    expect(railBefore).not.toBeNull();
    expect(Math.abs(railBefore!.width - 302)).toBeLessThanOrEqual(2);

    const railHandle = page.getByTestId('activity-rail-resize');
    const railHandleBox = await railHandle.boundingBox();
    expect(railHandleBox).not.toBeNull();
    const rx = railHandleBox!.x + railHandleBox!.width / 2;
    const ry = railHandleBox!.y + 200;
    await page.mouse.move(rx, ry);
    await page.mouse.down();
    await page.mouse.move(rx - 100, ry, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await rail.boundingBox())?.width ?? 0).toBeGreaterThan(railBefore!.width + 10);

    await screenshot(page, 'resizable-sidebars');
});

test('a session whose metadata requires a desktop shows the GUI requirement icon', async ({ context, page }) => {
    // No daemon is paired in this lane, so the requirement can only reach the composer from the
    // session metadata itself — the case the old roster-only lookup lost.
    const fixtureDir = path.dirname(process.env.HAPPY_DEV_LOOP_ACCOUNT!);
    const sessionId = fs.readFileSync(path.join(fixtureDir, 'happy-dev-session-id'), 'utf8').trim();
    const secret = Buffer.from(devLoopAccount().secret, 'base64url');

    await seedIsolatedAuth(context);
    await page.route('**/v2/sessions*', async (route) => {
        const response = await route.fetch();
        const data = await response.json() as { sessions?: Array<Record<string, unknown>> };
        for (const session of data.sessions ?? []) {
            if (session.id !== sessionId || typeof session.metadata !== 'string') continue;
            const raw = Buffer.from(session.metadata, 'base64');
            const nonceLength = nacl.secretbox.nonceLength;
            const opened = nacl.secretbox.open(raw.subarray(nonceLength), raw.subarray(0, nonceLength), secret);
            if (!opened) continue;
            const metadata = JSON.parse(Buffer.from(opened).toString('utf8')) as Record<string, unknown>;
            metadata.requiresDesktop = true;
            const nonce = nacl.randomBytes(nonceLength);
            const sealed = nacl.secretbox(Buffer.from(JSON.stringify(metadata)), nonce, secret);
            session.metadata = Buffer.concat([Buffer.from(nonce), Buffer.from(sealed)]).toString('base64');
            session.metadataVersion = (typeof session.metadataVersion === 'number' ? session.metadataVersion : 0) + 1;
        }
        const headers = { ...response.headers() };
        delete headers['content-encoding'];
        delete headers['content-length'];
        await route.fulfill({ status: response.status(), headers, body: JSON.stringify(data) });
    });

    await page.goto('/');
    await devSessionRow(page).click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('desktop-required-indicator')).toBeVisible({ timeout: 30_000 });
    await screenshot(page, 'chat-desktop-required');
});

test('the chat surface keeps the flat transcript rhythm', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/');

    const list = page.getByTestId('sessions-list');
    await devSessionRow(page).click();
    const composer = page.getByPlaceholder('Type a message ...');
    await expect(composer).toBeVisible({ timeout: 60_000 });

    // The desktop header is one band: a glass title/status bubble on the left, the
    // provider-reported model (when known) on the right. The status is part of the
    // bubble, not a separate bare icon.
    const headerBox = await page.getByTestId('chat-header').boundingBox();
    const titleGlassBox = await page.getByTestId('chat-title-glass').boundingBox();
    await expect(page.getByTestId('chat-header')).toBeVisible();
    await expect(page.getByTestId('chat-title-glass')).toBeVisible();
    await expect(page.getByTestId('chat-status')).toContainText(/online|offline/i);
    expect(headerBox).not.toBeNull();
    expect(titleGlassBox).not.toBeNull();
    // The desktop header keeps the title bubble on the column's centre line, not left-aligned
    // against the back control.
    expect(Math.abs(
        (headerBox!.x + headerBox!.width / 2) - (titleGlassBox!.x + titleGlassBox!.width / 2),
    )).toBeLessThan(6);

    const panel = page.getByTestId('composer-panel');
    const restingBorder = await panel.evaluate(
        (element) => getComputedStyle(element).borderTopColor,
    );
    await composer.click();
    await page.waitForTimeout(100);
    const focusedBorder = await panel.evaluate(
        (element) => getComputedStyle(element).borderTopColor,
    );
    // The composer wears a real frame only while it is the thing being written in.
    expect(restingBorder).toBe('rgba(0, 0, 0, 0)');
    expect(focusedBorder).not.toBe(restingBorder);
    // The composer itself is floating glass, not an opaque input card.
    const composerGlass = page.getByTestId('composer-glass');
    const composerFilter = await composerGlass.evaluate((element) => {
        const style = getComputedStyle(element);
        return (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).backdropFilter
            || (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter
            || 'none';
    });
    expect(composerFilter).not.toBe('none');
    // Sessions have no settings gear: the permission chip in the foot opens the same menu.
    await expect(page.getByTestId('composer-settings')).toHaveCount(0);
    // The permission status shares the foot outside the card with the context meter,
    // on wide/Tauri composers as well as the compact phone one.
    const permission = page.getByTestId('composer-permission');
    await expect(permission).toBeVisible();
    const panelBox = await panel.boundingBox();
    const permissionBox = await permission.boundingBox();
    expect(panelBox).not.toBeNull();
    expect(permissionBox).not.toBeNull();
    expect(permissionBox!.y).toBeGreaterThan(panelBox!.y + panelBox!.height - 1);
    const meter = page.getByTestId('context-meter');
    if (await meter.count()) {
        const meterBox = await meter.boundingBox();
        expect(meterBox).not.toBeNull();
        expect(Math.abs(
            (permissionBox!.y + permissionBox!.height / 2) - (meterBox!.y + meterBox!.height / 2),
        )).toBeLessThan(6);
        expect(permissionBox!.x).toBeLessThan(meterBox!.x);
    }

    // The permission menu hangs from the permission chip's side of the composer,
    // not from the far right where the model menu lives.
    await permission.click();
    const permissionMenuBox = await page.getByTestId('composer-permission-menu').boundingBox();
    expect(permissionMenuBox).not.toBeNull();
    expect(Math.abs(permissionMenuBox!.x - permissionBox!.x)).toBeLessThan(16);
    await page.mouse.click(700, 500);
    await expect(page.getByTestId('composer-permission-menu')).toHaveCount(0);

    // One composer selector carries the model and the thinking effort; permission
    // and profile live in Session info instead.
    const modelSelector = page.getByTestId('composer-model-selector');
    await expect(modelSelector).toBeVisible();
    await expect(modelSelector).toContainText('Default');
    await expect(modelSelector).not.toContainText('Auto');
    await expect(page.getByTestId('composer-attach')).toBeVisible();
    await expect(page.getByTestId('composer-profile')).toHaveCount(0);
    await page.getByTestId('composer-attach').click();
    await expect(page.getByTestId('attach-photos')).toBeVisible();
    await expect(page.getByTestId('attach-files')).toBeVisible();
    // Camera is a native composer affordance; the wide/web menu stays compact.
    await expect(page.getByTestId('attach-camera')).toHaveCount(0);
    // The menu is the platform material, not an opaque surface: Chromium gets
    // the browser's backdrop-filter from the shared glass surface.
    const glass = page.getByTestId('floating-overlay-glass');
    await expect(glass).toBeVisible();
    const glassFilter = await glass.evaluate((element) => {
        const style = getComputedStyle(element);
        return (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).backdropFilter
            || (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter
            || 'none';
    });
    expect(glassFilter).not.toBe('none');
    await page.mouse.click(700, 500);

    // One control opens a two-level menu: Model and Effort. Claude's effort
    // scale belongs to the harness, so Default still offers it; the selector
    // then reads `Default · Medium`, as the new iOS composer does.
    await modelSelector.click();
    await expect(page.getByTestId('model-menu-profile')).toBeVisible();
    await expect(page.getByTestId('model-menu-model')).toBeVisible();
    await expect(page.getByTestId('model-menu-effort')).toBeVisible();
    // The model menu belongs to the right-hand selector cluster.
    const selectorBox = await modelSelector.boundingBox();
    const modelMenuBox = await page.getByTestId('composer-model-menu').boundingBox();
    expect(selectorBox).not.toBeNull();
    expect(modelMenuBox).not.toBeNull();
    expect(modelMenuBox!.x + modelMenuBox!.width).toBeGreaterThanOrEqual(selectorBox!.x + selectorBox!.width - 1);
    await expect(page.getByText('PERMISSION MODE', { exact: true })).toHaveCount(0);
    await page.getByTestId('model-menu-effort').click();
    await page.getByTestId('effort-option-medium').click();
    await expect(modelSelector).toContainText('Default · Medium');

    // The profile list is a leaf of the same menu, with the current profile
    // checked rather than repeated in the first-level row.
    await modelSelector.click();
    await page.getByTestId('model-menu-profile').click();
    await expect(page.getByTestId('profile-option-none')).toContainText('No Profile');
    await expect(page.getByTestId('profile-manage')).toBeVisible();
    await page.mouse.click(700, 500);
    await expect(page.getByTestId('model-menu-model')).toBeVisible();
    await page.getByTestId('model-menu-model').click();
    await page.getByTestId('model-option-opus').click();
    await expect(modelSelector).toContainText('Opus · Medium');
    await modelSelector.click();
    await page.getByTestId('model-menu-model').click();
    await page.getByTestId('model-option-default').click();
    await expect(modelSelector).toContainText('Default · Medium');

    const bubble = page.locator('[data-testid^="user-message-bubble-"]').first();
    await expect(bubble).toBeVisible();
    const bubbleStyle = await bubble.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
            borderRadius: style.borderRadius,
            paddingLeft: style.paddingLeft,
            paddingTop: style.paddingTop,
        };
    });
    expect(bubbleStyle).toEqual({
        borderRadius: '12px',
        paddingLeft: '12px',
        paddingTop: '4px',
    });

    // The turn's closing line now carries the time context; the old centred
    // dividers between turns are gone.
    await expect(page.getByTestId('chat-time-divider')).toHaveCount(0);

    await screenshot(page, 'chat-flat');
});

test('session info owns profile, permission and sandbox', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');
    await devSessionRow(page).click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    const sessionId = new URL(page.url()).pathname.split('/')[2];
    await page.goto(`/session/${sessionId}/info`);
    await expect(page.getByText(/session settings/i).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('No Profile', { exact: true })).toBeVisible();
    await expect(page.getByText('Default', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Sandbox Isolation', { exact: true })).toBeVisible();

    // An existing session exposes its GUI requirement as a capability choice, not a restart mode.
    const guiRequirement = page.getByTestId('session-info-gui-requirement');
    await expect(guiRequirement).toBeVisible();
    await guiRequirement.click();
    const guiRequirementMenu = page.getByTestId('info-gui-requirement-menu');
    await expect(guiRequirementMenu).toBeVisible();
    await expect(guiRequirementMenu.getByText('No', { exact: true })).toBeVisible();
    await expect(guiRequirementMenu.getByText('Yes', { exact: true })).toBeVisible();
    await page.getByTestId('info-gui-requirement-menu-backdrop').click({ position: { x: 4, y: 4 } });
    await expect(guiRequirementMenu).toHaveCount(0);

    // The bar's overflow keeps the recovery actions reachable as a native-style action menu.
    await page.getByTestId('session-info-actions').click();
    const quickActions = page.getByTestId('info-quick-actions-menu');
    await expect(quickActions).toBeVisible();
    await expect(page.getByTestId('info-quick-actions-menu-rebuild-cache')).toContainText('Rebuild Message Cache');
    await expect(page.getByTestId('info-quick-actions-menu-copy-metadata')).toContainText('Copy Metadata');
    await expect(page.getByTestId('info-quick-actions-menu-copy-session-id')).toContainText('Happy Session ID');
    await page.getByTestId('info-quick-actions-menu-backdrop').click({ position: { x: 4, y: 4 } });
    await expect(quickActions).toHaveCount(0);

    await screenshot(page, 'session-info');
});

test('the stop control is neutral, rounded, and long-press only', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/composer-stop');

    const stop = page.getByTestId('composer-stop-glyph');
    await expect(stop).toBeVisible({ timeout: 30_000 });
    const glyph = await stop.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
            width: style.width,
            height: style.height,
            borderRadius: style.borderRadius,
            backgroundColor: style.backgroundColor,
        };
    });
    expect(glyph).toMatchObject({ width: '14px', height: '14px', borderRadius: '4px' });
    expect(glyph.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');

    const action = page.getByTestId('composer-primary-action');
    const circle = await action.evaluate((element) => getComputedStyle(element.parentElement!).backgroundColor);
    // Stop keeps send's neutral surface; it is not the black send fill.
    expect(circle).not.toBe('rgb(0, 0, 0)');
    await screenshot(page, 'composer-stop-rest');

    // A short tap does nothing; the same control stops only when held.
    await action.click();
    await expect(page.getByText('Stopped', { exact: true })).toHaveCount(0);
    const box = await action.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(650);
    await page.mouse.up();
    await expect(page.getByText('Stopped', { exact: true })).toBeVisible();

    await screenshot(page, 'composer-stop');
});

test('the slash command palette runs no-arg commands and inserts skill commands', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/slash-commands');

    await expect(page.getByTestId('slash-command-demo')).toBeVisible({ timeout: 60_000 });
    const input = page.getByTestId('composer-input');
    await input.click();
    await input.fill('/');

    await expect(page.getByTestId('command-suggestion-code-review')).toBeVisible();
    await expect(page.getByTestId('command-suggestion-code-review')).toContainText('Review changes carefully');
    await expect(page.getByTestId('command-suggestion-compact')).toBeVisible();
    await screenshot(page, 'slash-command-palette');

    await page.getByTestId('command-suggestion-compact').click();
    await expect(page.getByTestId('slash-command-status')).toHaveText('Ran /compact immediately');
    await expect(input).toHaveValue('');

    await input.fill('/');
    await expect(page.getByTestId('command-suggestion-code-review')).toBeVisible();
    await page.getByTestId('command-suggestion-code-review').click();
    await expect(input).toHaveValue('/code-review ');
    await screenshot(page, 'slash-command-skill-inserted');

    await input.fill('/code-review fix the cache');
    await page.getByTestId('composer-primary-action').click();
    await expect(page.getByTestId('slash-command-status'))
        .toHaveText('Sent "/code-review fix the cache" · read_skill(code-review)');
});

test('settings groups use the flat item rhythm', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/settings');

    await expect(page.getByText('Settings').first()).toBeVisible({ timeout: 60_000 });
    const group = page.getByTestId('item-group').first();
    await expect(group).toBeVisible();

    const groupStyle = await group.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
            borderRadius: style.borderRadius,
            boxShadow: style.boxShadow,
            marginLeft: style.marginLeft,
        };
    });
    // A group is a flat band in the content column, not a floating card.
    expect(groupStyle).toEqual({
        borderRadius: '0px',
        boxShadow: 'none',
        marginLeft: '0px',
    });

    await screenshot(page, 'settings-flat');
});

test('each settled turn closes with its own summary and trace toggle', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns');

    // One closing line per turn, in the place that turn ended, rather than one
    // footer derived from the newest prompt.
    await expect(page.getByTestId('turn-summary')).toHaveCount(2, { timeout: 60_000 });
    // The harness identity and its trace toggle open each turn.
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(2);
    await expect(page.getByText('Claude', { exact: true })).toHaveCount(2);
    // Settled turns hide their tool rows by default; the toggle offers them.
    await expect(page.getByText('View traces', { exact: true })).toHaveCount(2);
    await expect(page.getByText('Hide traces', { exact: true })).toHaveCount(0);
    // A prompt sent into the running turn closes it as Steered, inside the
    // same turn rather than opening another one.
    await expect(page.getByText('Completed in 3s · Steered after 1s', { exact: true })).toBeVisible();
    // The clock and trace action ride the identity line and reveal on hover,
    // as desktop's message meta does.
    const turnRow = page.getByTestId('agent-turn-row').first();
    const turnMeta = page.getByTestId('agent-turn-meta').first();
    expect(await turnMeta.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
    await turnRow.hover();
    expect(await turnMeta.evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
    await expect(page.getByText('ls /demo', { exact: true })).toBeHidden();
    await expect(page.getByText('second.ts', { exact: true })).toBeHidden();

    // Showing the newest turn's traces brings back only its rows. History
    // keeps the run's full height; only a running turn is clipped, because
    // collapsing history is what left the list with blank space above it.
    await page.getByText('View traces', { exact: true }).first().click();
    await expect(page.getByText('second.ts', { exact: true })).toBeVisible();
    await expect(page.getByText('ls /demo', { exact: true })).toBeHidden();
    const run = page.getByTestId('tool-run');
    const runBox = await run.boundingBox();
    expect(runBox).not.toBeNull();
    expect(Math.round(runBox!.height)).toBeGreaterThan(300);
    await expect(page.getByText('9.ts', { exact: true })).toBeVisible();
    await expect(page.getByText('3 earlier calls', { exact: true })).toHaveCount(0);

    // Folding it away again leaves the assistant text and hides its rows.
    await page.getByText('Hide traces', { exact: true }).first().click();
    await expect(page.getByText('second.ts', { exact: true })).toBeHidden();
    await expect(page.getByText('The second turn is finished.', { exact: true })).toBeVisible();
    await expect(page.getByText('View traces', { exact: true })).toHaveCount(2);

    await screenshot(page, 'chat-turns-traces');
});

test('turn fold baseline matches the settled-turn rendering contract', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline');

    // One finished turn: its closing line, its identity row and one trace toggle.
    await expect(page.getByTestId('turn-summary')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByText('Completed in 12s', { exact: true })).toBeVisible();
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(1);
    await expect(page.getByText('Claude', { exact: true })).toBeVisible();
    await expect(page.getByText('View traces', { exact: true })).toHaveCount(1);
    await expect(page.getByText('3 tools', { exact: true })).toBeVisible();
    await expect(page.getByText('3.4k tokens', { exact: true })).toBeVisible();
    await expect(page.getByTestId('agent-turn-traces-tokens')).toHaveText('3.4k tokens');
    await expect(page.getByTestId('agent-turn-traces')).toHaveAttribute('aria-label', 'View traces, 3 tools · 3.4k tokens');
    await expect(page.getByTestId('turn-summary-copy')).toHaveCount(1);

    // The prose stays readable while the turn's work is folded. The baseline
    // intentionally keeps every assistant reply, as Desktop does.
    const user = page.getByTestId('user-message-bubble-baseline-user');
    const turnRow = page.getByTestId('agent-turn-row');
    const inspect = page.getByTestId('agent-message-block-baseline-inspect');
    const final = page.getByTestId('agent-message-block-baseline-final');
    const summary = page.getByTestId('turn-summary');
    for (const block of [user, inspect, final, summary]) {
        await expect(block).toBeVisible();
    }
    // All three calls fold, including the Edit (file_diff); only the
    // expanded trace brings the diff back.
    await expect(page.getByTestId('tool-call-baseline-t1')).toHaveCount(0);
    await expect(page.getByTestId('tool-call-baseline-t2')).toHaveCount(0);
    await expect(page.getByTestId('tool-call-baseline-t3')).toHaveCount(0);

    const center = async (locator: ReturnType<Page['getByTestId']>): Promise<number> => {
        const box = await locator.boundingBox();
        expect(box).not.toBeNull();
        return box!.y + box!.height / 2;
    };
    const u = await center(user);
    const r = await center(turnRow);
    const i = await center(inspect);
    const f = await center(final);
    const s = await center(summary);
    expect(u).toBeLessThan(r);
    expect(r).toBeLessThan(i);
    expect(i).toBeLessThan(f);
    expect(f).toBeLessThan(s);

    // Hover reveals the trace toggle and clock; the closed state has one control.
    expect(await page.getByTestId('agent-turn-meta').evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
    await turnRow.hover();
    expect(await page.getByTestId('agent-turn-meta').evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
    await screenshot(page, 'turnfold-baseline-web-closed');

    // Opening brings back the Bash call, the intermediate prose and the
    // two-call Edit/Read run, in that order, before the final answer.
    await page.getByTestId('agent-turn-traces').click();
    await expect(page.getByText('Hide traces', { exact: true })).toBeVisible();
    await expect(page.getByText('3 tools', { exact: true })).toBeVisible();
    await expect(page.getByText('3.4k tokens', { exact: true })).toBeVisible();
    await expect(page.getByTestId('agent-turn-traces')).toHaveAttribute('aria-label', 'Hide traces, 3 tools · 3.4k tokens');
    await expect(page.getByTestId('tool-call-baseline-t1')).toBeVisible();
    await expect(page.getByTestId('tool-call-baseline-t2')).toBeVisible();
    await expect(page.getByTestId('tool-call-baseline-t3')).toBeVisible();
    await expect(page.getByTestId('tool-call-baseline-t1-verb')).toHaveText('Bash');
    await expect(page.getByTestId('tool-call-baseline-t1-subject')).toHaveText('npm test');
    await expect(page.getByTestId('tool-call-baseline-t2-verb')).toHaveText('Edited');
    await expect(page.getByTestId('tool-call-baseline-t2-subject')).toHaveText('Cache.swift');
    await expect(page.getByTestId('tool-call-baseline-t2-added')).toHaveText('+1');
    await expect(page.getByTestId('tool-call-baseline-t2-deleted')).toHaveText('−1');
    await expect(page.getByTestId('tool-call-baseline-t3-verb')).toHaveText('Read');
    await expect(page.getByTestId('tool-call-baseline-t3-subject')).toHaveText('CacheTests.swift');
    await expect(page.getByTestId('tool-run')).toBeVisible();
    // Opening the trace disables grouping for this settled turn: Edit and
    // Read are rows of their own, with no section summary replacing them.
    await expect(page.getByTestId('tool-section-summary')).toHaveCount(0);
    // The inverted list anchors its bottom edge, so opening moves the rows
    // above it; measure the open layout after the toggle.
    const rOpen = await center(turnRow);
    const t1 = await center(page.getByTestId('tool-call-baseline-t1'));
    const iOpen = await center(inspect);
    const t2 = await center(page.getByTestId('tool-call-baseline-t2'));
    const t3 = await center(page.getByTestId('tool-call-baseline-t3'));
    const fOpen = await center(final);
    expect(rOpen).toBeLessThan(t1);
    expect(t1).toBeLessThan(iOpen);
    expect(iOpen).toBeLessThan(t2);
    expect(t2).toBeLessThan(t3);
    expect(t3).toBeLessThan(fOpen);
    await screenshot(page, 'turnfold-baseline-web-open');

    // Folding hides only the tool rows; every assistant reply stays.
    await page.getByTestId('agent-turn-traces').click();
    await expect(page.getByTestId('tool-call-baseline-t1')).toHaveCount(0);
    await expect(inspect).toBeVisible();
    await expect(final).toBeVisible();
});

test('desktop messages select text with the mouse instead of the touch hold menu', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/dev/messages-demo');
    await expect(page.getByText('Can you help me debug my application and make some improvements?')).toBeVisible({ timeout: 60_000 });

    // Holding the mouse on a message must not lift the iOS hold card.
    const bubble = page.getByTestId('user-message-bubble-user-1');
    const bubbleBox = await bubble.boundingBox();
    expect(bubbleBox).not.toBeNull();
    const text = page.getByText('Can you help me debug my application and make some improvements?');
    const textBox = await text.boundingBox();
    expect(textBox).not.toBeNull();
    const startX = textBox!.x + 4;
    const endX = Math.min(textBox!.x + textBox!.width - 4, textBox!.x + 280);
    const lineY = textBox!.y + textBox!.height / 2;
    await page.mouse.move(startX, lineY);
    await page.mouse.down();
    await page.waitForTimeout(600);
    await expect(page.getByTestId('message-lift-card')).toHaveCount(0);
    await page.mouse.move(endX, lineY, { steps: 14 });
    await page.mouse.up();
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected.length).toBeGreaterThan(0);
    expect(selected).toContain('Can you help me');
    await screenshot(page, 'desktop-message-selection');

    // The quick whole-message copy stays on desktop.
    await page.getByTestId('user-message-copy-user-1').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'Can you help me debug my application and make some improvements?',
    );
    await expect(bubble).toBeVisible();
    expect(bubbleBox!.width).toBeGreaterThan(0);
});

test('holding a compact tool row copies its subject without the touch hold menu', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/dev/turn-fold-baseline');
    await expect(page.getByTestId('agent-turn-traces')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('agent-turn-traces').click();
    const row = page.getByTestId('tool-call-baseline-t3');
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute('aria-label', 'Read CacheTests.swift');
    const box = await row.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await expect(page.getByTestId('message-lift-card')).toHaveCount(0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('CacheTests.swift');
    await screenshot(page, 'turnfold-baseline-web-tool-copy');
});

test('turn fold baseline keeps tool-only and running turns from collapsing', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/turn-fold-baseline?state=tool-only');
    await expect(page.getByTestId('turn-summary')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByText('Completed in 4s', { exact: true })).toBeVisible();
    await expect(page.getByTestId('turn-summary-copy')).toHaveCount(0);
    await expect(page.getByText('View traces', { exact: true })).toHaveCount(1);
    await expect(page.getByText('2 tools', { exact: true })).toBeVisible();
    await expect(page.getByText('2.1k tokens', { exact: true })).toBeVisible();
    await expect(page.getByTestId('agent-turn-traces')).toHaveAttribute('aria-label', 'View traces, 2 tools · 2.1k tokens');
    // No final answer: the last step stands for the turn, with the earlier
    // Bash call still folded behind the trace control. The service failure
    // stays visible below the step even while folded.
    await expect(page.getByTestId('tool-call-tool-only-test')).toHaveCount(0);
    const closedRead = page.getByTestId('tool-call-tool-only-read');
    const failure = page.getByTestId('agent-failure-tool-only-error');
    await expect(closedRead).toBeVisible();
    await expect(failure).toBeVisible();
    await expect(failure).toContainText('Error: test runner crashed');
    const retryAction = page.getByTestId('agent-failure-action-tool-only-error');
    await expect(retryAction).toBeVisible();
    await expect(retryAction).toHaveText('Retry');
    const closedRow = page.getByTestId('agent-turn-row');
    expect((await closedRow.boundingBox())!.y).toBeLessThan((await closedRead.boundingBox())!.y);
    expect((await closedRead.boundingBox())!.y).toBeLessThan((await failure.boundingBox())!.y);
    await screenshot(page, 'turnfold-baseline-web-tool-only-closed');

    await page.getByTestId('agent-turn-traces').click();
    await expect(page.getByTestId('agent-turn-traces')).toHaveAttribute('aria-label', 'Hide traces, 2 tools · 2.1k tokens');
    await expect(page.getByTestId('tool-call-tool-only-test')).toBeVisible();
    await expect(page.getByTestId('tool-call-tool-only-read')).toBeVisible();
    await expect(page.getByTestId('tool-run')).toBeVisible();
    // Opened turns are ungrouped; the summary only belongs to a closed
    // grouping, never to the rows the reader asked to see.
    await expect(page.getByTestId('tool-section-summary')).toHaveCount(0);
    await expect(failure).toBeVisible();
    const openRun = page.getByTestId('tool-run');
    expect((await page.getByTestId('agent-turn-row').boundingBox())!.y).toBeLessThan((await openRun.boundingBox())!.y);
    await screenshot(page, 'turnfold-baseline-web-tool-only-open');

    // Retry maps to the failed turn's opening prompt and records its
    // resolution in place, replacing the action.
    await page.getByTestId('agent-failure-action-tool-only-error').click();
    await expect(page.getByTestId('turn-fold-baseline-last-action'))
        .toHaveText('retry:tool-only-error:Run the checks.');
    await expect(page.getByTestId('agent-failure-resolution-tool-only-error')).toContainText('Retried');
    await expect(page.getByTestId('agent-failure-action-tool-only-error')).toHaveCount(0);

    // A running turn has no fold and its live line stays at the end.
    await page.goto('/dev/turn-fold-baseline?state=running');
    await expect(page.getByTestId('live-turn-summary')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('turn-summary')).toHaveCount(0);
    await expect(page.getByText('View traces', { exact: true })).toHaveCount(0);
    await expect(page.getByText('3 tools', { exact: true })).toHaveCount(0);
    // Grouped live: the earlier Bash+Read run is one ended summary line,
    // and the still-running Bash run shows only its latest call.
    await expect(page.getByTestId('tool-section-summary')).toContainText('Bash · Read');
    await expect(page.getByText('Running the suite now.', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tool-call-running-read')).toHaveCount(0);
    await expect(page.getByTestId('tool-call-running-bash')).toHaveCount(0);
    await expect(page.getByTestId('tool-call-running-test')).toHaveCount(0);
    await expect(page.getByTestId('tool-call-running-live-read')).toBeVisible();
    await expect(page.getByTestId('tool-call-running-live-read-verb')).toHaveText('Reading');
    await expect(page.getByTestId('tool-call-running-live-read-subject')).toHaveText('Cache.swift');
    await expect(page.getByTestId('tool-call-running-live-read-spinner')).toBeVisible();
    await screenshot(page, 'turnfold-baseline-web-running');

    // A plain answer has nothing to fold and therefore no trace control.
    await page.goto('/dev/turn-fold-baseline?state=plain');
    await expect(page.getByTestId('turn-summary')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByText('Completed in 4s', { exact: true })).toBeVisible();
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(1);
    await expect(page.getByText('View traces', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('agent-message-block-plain-answer')).toBeVisible();
});

test('turning off Group Tool Calls lists every tool call separately', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/settings/appearance');
    const toggle = page.getByTestId('settings-appearance-group-tool-calls');
    await expect(toggle).toBeVisible({ timeout: 60_000 });
    await toggle.click();
    await expect(page.getByText('Group Tool Calls', { exact: true })).toBeVisible();

    // Running: no grouped summary line; every ended and live call is a row.
    await page.goto('/dev/turn-fold-baseline?state=running');
    await expect(page.getByTestId('live-turn-summary')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('tool-section-summary')).toHaveCount(0);
    await expect(page.getByTestId('tool-run')).toHaveCount(0);
    for (const id of [
        'tool-call-running-read',
        'tool-call-running-bash',
        'tool-call-running-test',
        'tool-call-running-live-read',
    ]) {
        await expect(page.getByTestId(id)).toBeVisible();
    }
    await screenshot(page, 'turnfold-baseline-web-running-ungrouped');

    // Closed Desktop still folds all work; opening brings every call back individually.
    await page.goto('/dev/turn-fold-baseline');
    await expect(page.getByTestId('agent-turn-traces')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('tool-call-baseline-t2')).toHaveCount(0);
    await page.getByTestId('agent-turn-traces').click();
    await expect(page.getByTestId('tool-call-baseline-t1')).toBeVisible();
    await expect(page.getByTestId('tool-call-baseline-t2')).toBeVisible();
    await expect(page.getByTestId('tool-call-baseline-t3')).toBeVisible();
    await expect(page.getByTestId('tool-run')).toHaveCount(0);
    await expect(page.getByTestId('tool-section-summary')).toHaveCount(0);
    await screenshot(page, 'turnfold-baseline-web-open-ungrouped');
});

test('turn fold failure actions map context overflow to New chat', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=context-failure');

    const failure = page.getByTestId('agent-failure-context-error');
    await expect(failure).toBeVisible({ timeout: 60_000 });
    await expect(failure).toContainText('This conversation is too long');
    const action = page.getByTestId('agent-failure-action-context-error');
    await expect(action).toHaveText('New chat');
    await screenshot(page, 'turnfold-baseline-web-context-failure');

    await action.click();
    await expect(page.getByTestId('turn-fold-baseline-last-action'))
        .toHaveText('newChat:context-error:Rewrite the entire repository.');
    await expect(page.getByTestId('agent-failure-resolution-context-error')).toContainText('Handled');
    await expect(page.getByTestId('agent-failure-action-context-error')).toHaveCount(0);
});

test('turn fold failure actions switch to the composer model and continue', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=switch-failure');

    const failure = page.getByTestId('agent-failure-switch-error');
    await expect(failure).toBeVisible({ timeout: 60_000 });
    await expect(failure).toContainText('Codex usage limit reached');
    const action = page.getByTestId('agent-failure-action-switch-error');
    await expect(action).toHaveText('Switch to Astra and continue');
    await screenshot(page, 'turnfold-baseline-web-switch-failure');

    await action.click();
    await expect(page.getByTestId('turn-fold-baseline-last-action'))
        .toHaveText('switch:switch-error:Continue the migration.:Astra');
    await expect(page.getByTestId('agent-failure-resolution-switch-error')).toContainText('Switched to Astra');
    await expect(page.getByTestId('agent-failure-action-switch-error')).toHaveCount(0);
});

test('opening and folding a trace keeps the tapped control in place', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=anchor');

    const controls = page.getByTestId('agent-turn-traces');
    await controls.first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1_200);
    const list = page.getByTestId('chat-list');
    await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(400);
    await list.evaluate((el) => {
        el.scrollTop = 500;
        el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(800);
    expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);

    // Pick a trace control in the middle of the viewport so the list can hold
    // its place in both directions; use its element handle across both toggles
    // because opening rows can change the rendered order of turns.
    let handle: ElementHandle<SVGElement | HTMLElement> | null = null;
    const count = await controls.count();
    for (let i = 0; i < count; i += 1) {
        const box = await controls.nth(i).boundingBox();
        if (box && box.y > 200 && box.y < 700) {
            handle = await controls.nth(i).elementHandle();
            break;
        }
    }
    expect(handle).not.toBeNull();
    const read = () => handle!.evaluate((el: Element) => {
        const rect = el.getBoundingClientRect();
        return { y: rect.top, text: el.textContent };
    });
    const before = await read();
    expect(before.text).toContain('View traces');

    await handle!.click();
    await expect.poll(async () => (await read()).text).toContain('Hide traces');
    await expect.poll(async () => Math.abs((await read()).y - before.y)).toBeLessThanOrEqual(1);
    await screenshot(page, 'turnfold-baseline-web-anchor-open');

    await handle!.click();
    await expect.poll(async () => (await read()).text).toContain('View traces');
    await expect.poll(async () => Math.abs((await read()).y - before.y)).toBeLessThanOrEqual(1);
    await screenshot(page, 'turnfold-baseline-web-anchor-folded');
});

test('a failure resolution shared in session metadata settles the card', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=shared-failure');

    const failure = page.getByTestId('agent-failure-shared-failure-error');
    await expect(failure).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('agent-failure-resolution-shared-failure-error')).toContainText('Switched to Astra');
    await expect(page.getByTestId('agent-failure-action-shared-failure-error')).toHaveCount(0);
    await screenshot(page, 'turnfold-baseline-web-shared-failure');
});

test('compaction renders one activity row with token counts and a worked-for summary', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=compaction');

    const row = page.getByTestId('agent-compaction-compaction-event');
    await expect(row).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('agent-compaction-compaction-event-label')).toHaveText('Compacted context');
    await expect(page.getByTestId('agent-compaction-compaction-event-subject')).toHaveText('249k → 5.3k tokens');
    const iconBox = await page.getByTestId('agent-compaction-compaction-event-icon').boundingBox();
    const labelBox = await page.getByTestId('agent-compaction-compaction-event-label').boundingBox();
    expect(iconBox).not.toBeNull();
    expect(labelBox).not.toBeNull();
    expect(iconBox!.x).toBeLessThan(labelBox!.x);
    await expect(page.getByTestId('turn-summary')).toContainText('Worked for 27s');
    await screenshot(page, 'turnfold-baseline-web-compaction');
});

test('compaction detail shows before/after tokens and failure reason', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/compaction-detail');
    await expect(page.getByTestId('compaction-detail')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('compaction-detail-status')).toBeVisible();
    await expect(page.getByTestId('compaction-detail-before')).toContainText('249k tokens');
    await expect(page.getByTestId('compaction-detail-after')).toContainText('5.3k tokens');
    await screenshot(page, 'compaction-detail-web-completed');

    await page.goto('/dev/compaction-detail?status=failed');
    await expect(page.getByTestId('compaction-detail-failure')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('compaction-detail-failure')).toContainText('provider refused');
    await screenshot(page, 'compaction-detail-web-failed');
});

test('configuration changes render as notices before the answer', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=configuration');

    await expect(page.getByTestId('agent-configuration-configuration-event')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('agent-configuration-configuration-event-model')).toHaveText('Model Sonnet → Opus');
    await expect(page.getByTestId('agent-configuration-configuration-event-effort')).toHaveText('Effort Medium → High');
    await expect(page.getByTestId('agent-configuration-configuration-event-permissions')).toHaveText('Permissions Default → Yolo');
    await expect(page.getByTestId('agent-configuration-configuration-event-profile')).toHaveText('Profile Anthropic (Default) → DeepSeek (Reasoner)');
    await screenshot(page, 'turnfold-baseline-web-configuration');
});

test('request_user_input renders the question card without folding', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=question');

    const row = page.getByTestId('tool-call-question-request-user-input');
    await expect(row).toBeVisible({ timeout: 60_000 });
    await expect(row).toContainText('Deploy');
    await expect(page.getByTestId('ask-user-question-answers')).toBeVisible();
    await expect(page.getByTestId('ask-user-question-rule-0')).toHaveText('Choose one');
    await expect(page.getByTestId('ask-user-question-option-0-0')).toBeVisible();
    await expect(page.getByTestId('ask-user-question-option-0-1')).toBeVisible();
    await expect(page.getByTestId('ask-user-question-answer-0')).toHaveText('Canary');
    await expect(page.getByTestId('ask-user-question-submit')).toBeVisible();
    await screenshot(page, 'turnfold-baseline-web-question-alias');
});

test('a finished turn still closes when a tool row is stuck running', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?stale=1');

    // The session is idle and the turn's tool row never saw its end event;
    // the durable turn-end / idle session still closes the turn.
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0, { timeout: 60_000 });
    await expect(page.getByTestId('turn-summary')).toHaveCount(3);
    await expect(page.getByText('Completed in 1s', { exact: true })).toBeVisible();
    // This turn has no answer, so its last step stays standing for it even
    // though the stale running marker is still on the row.
    await expect(page.getByText('npm test', { exact: true })).toBeVisible();
});

test('a turn running while the App was elsewhere is not drawn as completed', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?running=1');

    // The turn-start names an open turn and no durable end has arrived; the
    // session's presence flag is false because this device was on another
    // conversation, and the newest message is older than the 60s stale window.
    // The fallback used to turn that into Completed on the first frame after
    // switching. A protocol-opened turn stays open until its durable end, and draws
    // its live line instead.
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId('turn-summary')).toHaveCount(0);
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(1);

    await screenshot(page, 'chat-turns-background-running');
});

test('a turn whose prompt is outside the window folds behind its trace control', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?orphan=1');

    // The prompt is older than the loaded window, so the duration is unknown
    // — but the durable turn-end still closes the turn and synthesizes the
    // orphan turn for folding.
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0, { timeout: 60_000 });
    await expect(page.getByTestId('turn-summary')).toHaveCount(1);
    await expect(page.getByText('Completed', { exact: true })).toBeVisible();

    const turnRow = page.getByTestId('agent-turn-row');
    await expect(turnRow).toBeVisible();
    await expect(page.getByTestId('tool-message-orphan-tool-0')).toBeVisible();
    await expect(page.getByTestId('tool-message-orphan-tool-23')).toHaveCount(0);
    await turnRow.hover();
    await expect(page.getByTestId('agent-turn-traces-count')).toHaveText('24 tools');
    await expect(page.getByTestId('agent-turn-traces')).toHaveAttribute('aria-label', 'View traces, 24 tools');

    // Opening the trace restores every call; a history run keeps its full
    // height, so the list can still page and nothing is clipped.
    await page.getByTestId('agent-turn-traces').click();
    const run = page.getByTestId('tool-run');
    const runBox = await run.boundingBox();
    expect(runBox).not.toBeNull();
    expect(Math.round(runBox!.height)).toBeGreaterThan(500);
    await expect(page.getByTestId('tool-section-summary')).toHaveCount(0);
    await expect(page.getByText('None earlier calls', { exact: true })).toHaveCount(0);
});

test('a stale steering flag does not turn a successful turn into Steered', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?stale-steer=1');

    // The send happened just after the first turn-end, so the flag is stale;
    // the durable boundary wins and the second turn opens normally.
    await expect(page.getByTestId('turn-summary')).toHaveCount(2, { timeout: 60_000 });
    await expect(page.getByText('Steered', { exact: false })).toHaveCount(0);
    await expect(page.getByText('Completed in 0s', { exact: true })).toHaveCount(2);
});

test('a late steered echo after a turn-end opens its own turn', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?late-steer=1');

    // The prompt was echoed as steered after the first turn had already ended, then opened
    // the second turn. Its bubble sits after the first turn's closing line, not between that
    // line and the second turn's identity row.
    const summary = page.getByTestId('turn-summary');
    await expect(summary).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(2);
    await expect(page.getByText('Steered', { exact: false })).toHaveCount(0);

    const center = async (locator: ReturnType<Page['getByTestId']>): Promise<number> => {
        const box = await locator.boundingBox();
        expect(box).not.toBeNull();
        return box!.y + box!.height / 2;
    };
    const a1 = await center(page.getByTestId('agent-message-block-late-steer-a1'));
    const s1 = await center(summary);
    const u2 = await center(page.getByTestId('user-message-bubble-late-steer-prompt-2'));
    const rows = await page.getByTestId('agent-turn-row').all();
    const turnCenters: number[] = [];
    for (const row of rows) {
        const box = await row.boundingBox();
        expect(box).not.toBeNull();
        turnCenters.push(box!.y + box!.height / 2);
    }
    turnCenters.sort((a, b) => a - b);
    const a2 = await center(page.getByTestId('agent-message-block-late-steer-a2'));
    expect(a1).toBeLessThan(s1);
    expect(s1).toBeLessThan(u2);
    expect(u2).toBeLessThan(turnCenters[1]!);
    expect(turnCenters[1]!).toBeLessThan(a2);

    // Desktop's user lane is right-aligned inside 76% of the column, so even a long bubble
    // keeps its left edge well to the right of the assistant prose start.
    const bubble = await page.getByTestId('user-message-bubble-late-steer-prompt-1').boundingBox();
    const assistant = await page.getByTestId('agent-message-block-late-steer-a1').boundingBox();
    expect(bubble).not.toBeNull();
    expect(assistant).not.toBeNull();
    expect(bubble!.x - assistant!.x).toBeGreaterThan(80);

    await screenshot(page, 'chat-turns-late-steer');
});

test('a finished turn closes while a background task is still running', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?background=1');

    // A background task is not this turn. Its row still exists in agentState, but the
    // user's turn settled when its own boundary arrived, so both closing lines are drawn.
    await expect(page.getByTestId('turn-summary')).toHaveCount(2, { timeout: 60_000 });
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0);
});

test('an injected cron turn is drawn separately with its origin mark', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?promptless-turn=1');

    // The cron wake-up is its own turn, and the mark says what started it. The user's turn
    // before it still closes on its own boundary.
    await expect(page.getByTestId('turn-summary')).toHaveCount(2, { timeout: 60_000 });
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(2);
    await expect(page.getByTestId('agent-turn-origin-cron')).toHaveCount(1);
    await expect(page.getByText('The background task finished.', { exact: true })).toBeVisible();
    await expect(page.getByText('The user turn finished.', { exact: true })).toBeVisible();
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0);
});

test('a promptless turn-start does not split a normal turn into two', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?single-turn=1');

    // Claude's turn-start often omits the prompt even though the user message is right there.
    // It belongs to that message, so the turn is drawn once, not once per boundary.
    await expect(page.getByTestId('turn-summary')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId('agent-turn-row')).toHaveCount(1);
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0);
});

test('a steered turn says it completed and when the steer landed', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?steered-timing=1');

    // The prompt was injected at 5m; the turn ended at 8m. The footer is a settled record,
    // so it states both — a steer time alone read like a pending intervention after the end.
    await expect(page.getByText('Completed in 8m 0s · Steered after 5m 0s', { exact: true })).toBeVisible({ timeout: 60_000 });
});

test('a durable turn-end settles even when a stale thinking flag survives', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?settled-thinking=1');

    // The turn-end is authoritative; a thinking flag that outlived it must not keep the live
    // line on "working". This is the stale presence the session list also showed.
    await expect(page.getByTestId('turn-summary')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0);
});

test('a durable turn-end closes while a background tool is still running', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?stale-end=1');

    // The end is the newest message; the running tool belongs to background work. Waiting
    // for it is what left the finished turn on "Calling tools".
    await expect(page.getByTestId('turn-summary')).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(0);
});

test('a task-end with content after it does not close the running turn', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?midturn=1');

    // Codex closes a model task before the tools it asked for run. That
    // turn-end is not the newest row and must not produce Completed.
    await expect(page.getByTestId('live-turn-summary')).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(3_500);
    await expect(page.getByTestId('live-turn-summary')).toBeVisible();
    await expect(page.getByTestId('turn-summary')).toHaveCount(0);
});

test('a queued prompt does not open its own turn while the agent is working', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?queued=1');

    // The prompt is waiting behind the running turn: it stays its own dimmed bubble below the
    // live status, without a separate label or count, and the transcript still has one live
    // turn rather than a second turn opened prematurely.
    const queuedBubble = page.getByTestId('user-message-bubble-queued-prompt');
    await expect(queuedBubble).toBeVisible({ timeout: 60_000 });
    const queuedStyle = await queuedBubble.evaluate((element) => {
        const bubble = getComputedStyle(element);
        const row = element.parentElement?.parentElement;
        return {
            borderWidth: bubble.borderTopWidth,
            opacity: row ? getComputedStyle(row).opacity : null,
        };
    });
    expect(queuedStyle.borderWidth).toBe('1px');
    expect(Number(queuedStyle.opacity)).toBeLessThan(1);
    await expect(page.getByTestId('queued-prompts')).toBeVisible();
    await expect(page.getByText('Queued · 2', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Queued', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('live-turn-summary')).toHaveCount(1);
    await expect(page.getByTestId('turn-summary')).toHaveCount(0);
    await screenshot(page, 'chat-queued');
});

test('a queued prompt becomes the next turn when turn-start names it', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/chat-turns?queued-promoted=1');

    // The same message is now the opener its turn-start named, so the queued state is gone
    // and both turns have settled summaries.
    await expect(page.getByTestId('turn-summary')).toHaveCount(2, { timeout: 60_000 });
    const bubble = page.getByTestId('user-message-bubble-queued-prompt');
    await expect(bubble).toBeVisible();
    expect(await bubble.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe('0px');
    await expect(page.getByTestId('queued-prompts')).toHaveCount(0);
});

test('a non-image attachment renders as a file card', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/messages-demo');

    await expect(page.getByText('Here are the two files.')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('user-attachment-image-0')).toBeVisible();
    const fileCard = page.getByTestId('user-attachment-file-1');
    await expect(fileCard).toBeVisible();
    await expect(fileCard).toContainText('report.pdf');
    await expect(fileCard).toContainText('18 KB');
    await screenshot(page, 'message-file-attachment');
});

test('a markdown file reference opens the viewer at its line and column', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/messages-demo');

    const reference = page.getByText('src/sync/sync.ts:1535:21', { exact: true });
    await expect(reference).toBeVisible({ timeout: 60_000 });
    await reference.click();
    await expect(page).toHaveURL(/\/session\/[^/]+\/file\?path=[^&]+&line=1535&column=21/);
});

test('safeguard events render the model, fallback and reason', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/messages-demo');

    // The informational notice names the refused model by display name.
    await expect(page.getByText(
        "Opus 5.5's safeguards stopped the response; continuing once with that noted.",
    )).toBeVisible({ timeout: 60_000 });
    // The fallback names both provider models and says the turn continues.
    await expect(page.getByText(
        'Safeguards flagged claude-opus-5-5; claude-opus-5 is answering instead and the turn continues.',
    )).toBeVisible();
    // The provider's reason travels with the row.
    await expect(page.getByText(
        'Reason: This request was blocked as our automated systems flagged a policy restriction.',
    )).toBeVisible();
    await screenshot(page, 'message-safeguard-events');
});

test('a running chat title carries the sheen sweep instead of blue thinking copy', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/shimmer-demo');
    const shimmer = page.getByTestId('shimmer-text-demo');
    await expect(shimmer).toBeVisible({ timeout: 60_000 });
    await expect(shimmer).toContainText('A chat title while it runs');
    const paint = await shimmer.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
            backgroundImage: style.backgroundImage,
            backgroundClip: style.webkitBackgroundClip || style.backgroundClip,
            textFill: style.webkitTextFillColor,
            animations: element.getAnimations().length,
        };
    });
    expect(paint.backgroundImage).toContain('linear-gradient');
    expect(paint.backgroundClip).toBe('text');
    expect(paint.textFill).toBe('rgba(0, 0, 0, 0)');
    expect(paint.animations).toBeGreaterThan(0);
    await screenshot(page, 'shimmer-text');
});

test('Happy Harness transcript renders Agent API runs, turn fold, grouped tools and the live turn', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Read the demo file and summarize it.')).toBeVisible();
    await expect(page.getByText('Done. The demo file exports')).toBeVisible();
    const traceToggle = page.getByTestId('agent-turn-traces');
    await expect(traceToggle).toBeVisible();
    await expect(traceToggle).toContainText('View traces');
    await expect(traceToggle).toContainText('2 tools');
    await expect(page.getByTestId('happy-harness-tool-section-toggle')).toHaveCount(0);
    await expect(page.getByTestId('turn-summary')).toBeVisible();
    await expect(page.getByTestId('live-turn-summary')).toBeVisible();
    await expect(page.getByTestId('live-turn-summary')).toContainText('Calling tools');
    await screenshot(page, 'happy-harness-transcript-collapsed');

    await traceToggle.click();
    await expect(page.getByTestId('happy-harness-tool-section-toggle')).toHaveCount(0);
    await expect(traceToggle).toContainText('Hide traces');
    await expect(page.getByTestId('tool-call-call-1')).toBeVisible();
    await expect(page.getByTestId('tool-call-call-2')).toBeVisible();
    await screenshot(page, 'happy-harness-transcript-traces');

    await expect(page.getByTestId('tool-call-call-1-verb')).toHaveText('Read');
    await expect(page.getByTestId('tool-call-call-1-subject')).toHaveText('first.ts');
    await expect(page.getByTestId('tool-call-call-1')).toHaveAttribute('aria-label', 'Read first.ts');
    await expect(page.getByTestId('tool-call-call-2-verb')).toHaveText('Bash');
    await expect(page.getByTestId('tool-call-call-2-subject')).toHaveText('npm test');
    await screenshot(page, 'happy-harness-transcript-tools');
});

test('Happy Harness transcript renders all typed AgentWire presentations', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?presentations=1');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('All typed presentations rendered.')).toBeVisible();
    // Result rows stand on their own while the turn is closed; ordinary calls fold.
    await expect(page.getByTestId('happy-harness-presentation-media')).toBeVisible();
    await expect(page.getByTestId('happy-harness-presentation-gen_ui')).toBeVisible();
    await expect(page.getByTestId('happy-harness-presentation-exploration')).toHaveCount(0);
    await page.getByTestId('agent-turn-traces').click();
    await expect(page.getByTestId('happy-harness-tool-section-toggle')).toHaveCount(0);
    const types = [
        'exploration',
        'exec_command',
        'background_terminal_interaction',
        'file_diff',
        'search',
        'agent_spawn',
        'media',
        'gen_ui',
        'artifact',
        'page',
        'user_input',
    ];
    for (const type of types) {
        await expect(page.getByTestId(`happy-harness-presentation-${type}`)).toBeVisible();
    }
    await expect(page.getByTestId('happy-harness-presentation-file_diff')).toContainText('a.ts');
    await expect(page.getByTestId('happy-harness-presentation-file_diff')).toContainText('+1');
    await expect(page.getByTestId('happy-harness-presentation-search')).toContainText('typebox value check');
    await expect(page.getByTestId('happy-harness-presentation-user_input')).toContainText('Steve');
    await expect(page.getByTestId('happy-harness-presentation-gen_ui')).toContainText('Hello');
    // The delegated row prefers the provider-reported model over the launch preset and marks a
    // real downgrade.
    await expect(page.getByTestId('happy-harness-delegated-model')).toHaveText('claude-opus-4-8');
    await expect(page.getByTestId('happy-harness-delegated-model-fallback')).toContainText('Fallback');
    await expect(page.getByTestId('agent-turn-traces-tokens')).toHaveText('1.4k tokens');
    await expect(page.getByTestId('happy-harness-media-image')).toBeVisible();
    await expect(page.getByTestId('happy-harness-media-audio')).toBeVisible();
    await expect(page.getByTestId('happy-harness-media-play-audio')).toBeVisible();
    await page.getByTestId('happy-harness-media-play-audio').click();
    await expect(page.locator('audio')).toBeVisible();
    await expect(page.getByText(/cannot contain a nested/)).toHaveCount(0);
    await expect(page.getByTestId('happy-harness-opaque-ui')).toContainText('Legacy ui block');
    await expect(page.getByTestId('happy-harness-opaque-action')).toBeVisible();
    await expect(page.getByTestId('happy-harness-opaque-quick_replies')).toBeVisible();
    await screenshot(page, 'happy-harness-presentations');
});

test('Happy Harness untyped tool details render official ToolDetail sections', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-tool-detail?case=plan');
    await expect(page.getByTestId('happy-harness-tool-detail')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-tool-detail-kind')).toHaveText('Plan');
    await expect(page.getByTestId('happy-harness-tool-detail-name')).toHaveText('Todo Write');
    await expect(page.getByTestId('happy-harness-tool-detail-status')).toContainText('Completed');
    const checklist = page.getByTestId(/^happy-harness-tool-detail-checklist-/);
    await expect(checklist).toContainText('Fix the eviction path');
    await expect(page.getByTestId(/^happy-harness-tool-detail-todo-1-/).first()).toContainText('Read the cache module');
    await screenshot(page, 'happy-harness-tool-detail-plan');

    await page.goto('/dev/happy-harness-tool-detail?case=mcp');
    await expect(page.getByTestId('happy-harness-tool-detail-kind')).toHaveText('Tool call', { timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-tool-detail-name')).toHaveText('linear · create issue');
    await expect(page.getByTestId('happy-harness-tool-detail')).toContainText('Fix cache eviction');
    await expect(page.getByTestId(/^happy-harness-tool-detail-code-/)).toContainText('Created ENG-42');
    await screenshot(page, 'happy-harness-tool-detail-mcp');

    await page.goto('/dev/happy-harness-tool-detail?case=terminal');
    await expect(page.getByTestId('happy-harness-tool-detail-kind')).toHaveText('Terminal', { timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-tool-detail-name')).toHaveText('Bash');
    const terminal = page.getByTestId('happy-harness-tool-detail-terminal-0');
    await expect(terminal).toContainText('npm test');
    await expect(terminal).toContainText('2 tests passed');
    await expect(terminal).toContainText('warning: deprecated flag');
    await screenshot(page, 'happy-harness-tool-detail-terminal');

    await page.goto('/dev/happy-harness-tool-detail?case=edit');
    await expect(page.getByTestId('happy-harness-tool-detail-kind')).toHaveText('File edit', { timeout: 60_000 });
    const diffFile = page.getByTestId('happy-harness-tool-detail-diff-file-0-0');
    await expect(diffFile).toContainText('a.ts');
    await expect(diffFile).toContainText('const a = 2;');
    await screenshot(page, 'happy-harness-tool-detail-edit');

    await page.goto('/dev/happy-harness-tool-detail?case=read');
    await expect(page.getByTestId('happy-harness-tool-detail-kind')).toHaveText('Exploration', { timeout: 60_000 });
    await expect(page.getByTestId(/^happy-harness-tool-detail-operations-/)).toContainText('/demo/src/first.ts');
    await expect(page.getByTestId(/^happy-harness-tool-detail-code-/)).toContainText('export const demo = 1;');
    await screenshot(page, 'happy-harness-tool-detail-read');

    await page.goto('/dev/happy-harness-tool-detail?case=review');
    await expect(page.getByTestId('happy-harness-tool-detail-kind')).toHaveText('Tool call', { timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-tool-detail-status')).toContainText('Failed');
    await expect(page.getByTestId(/^happy-harness-tool-detail-error-/)).toContainText('No such document');
    const review = page.getByTestId('happy-harness-tool-detail-review');
    await expect(review).toContainText('Denied');
    await expect(review).toContainText('High');
    await expect(review).toContainText('Low');
    await expect(review).toContainText('Stayed in the sandbox');
    await expect(review).toContainText('Outside the workspace boundary');
    await expect(page.getByText(/cannot contain a nested/)).toHaveCount(0);
    await screenshot(page, 'happy-harness-tool-detail-review');
});

test('Happy Harness loads older Agent API history from the paging footer', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-paging');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Newest answer.')).toBeVisible();
    await expect(page.getByText('Older answer from history.')).toHaveCount(0);
    const loadOlder = page.getByTestId('happy-harness-load-older');
    await expect(loadOlder).toBeVisible();
    await expect(loadOlder).toContainText('Retry');
    await loadOlder.click();
    await expect(page.getByTestId('happy-harness-older-loading')).toBeVisible();
    await expect(page.getByText('Older answer from history.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Newest answer.')).toBeVisible();
    await expect(page.getByTestId('happy-harness-load-older')).toHaveCount(0);
    await screenshot(page, 'happy-harness-history-paging');
});

test('Happy Harness rich presentation details render diff, audio and Gen UI', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?detail=gen_ui');
    await expect(page.getByTestId('happy-harness-presentation-detail-gen_ui')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-gen-ui')).toContainText('Hello');
    await expect(page.getByTestId('happy-harness-gen-ui')).toContainText('Continue');
    await expect(page.getByTestId('happy-harness-gen-ui')).toContainText('const ok = true;');
    await expect(page.getByTestId('happy-harness-gen-ui-plot-bar')).toContainText('Runs by day');
    await screenshot(page, 'happy-harness-presentation-gen-ui-detail');
    await page.goto('/dev/happy-harness-transcript?detail=file_diff');
    await expect(page.getByTestId('happy-harness-presentation-detail-file_diff')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('diff-text')).toBeVisible();
    await expect(page.getByTestId('happy-harness-diff-file-0')).toContainText('src/a.ts');
    await screenshot(page, 'happy-harness-presentation-diff-detail');
    await page.goto('/dev/happy-harness-transcript?detail=media');
    await expect(page.getByTestId('happy-harness-media-play-audio')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('happy-harness-media-play-audio').click();
    await expect(page.locator('audio')).toBeVisible();
    await expect(page.getByText(/cannot contain a nested/)).toHaveCount(0);
    await page.goto('/dev/happy-harness-transcript?detail=media_tree');
    await expect(page.getByTestId('happy-harness-media-tree')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-media-tree')).toContainText('Media tree layout');
    await expect(page.getByTestId('happy-harness-media-image')).toBeVisible();
    await screenshot(page, 'happy-harness-presentation-media-tree-detail');
});

test('Happy Harness pending attachment shows its sending state', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?pending=1');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    const pending = page.getByTestId('happy-harness-pending-message');
    await expect(pending).toContainText('Sending a file now.');
    await expect(pending).toContainText('notes.pdf');
    await expect(page.getByTestId('user-attachment-sending')).toBeVisible();
    await screenshot(page, 'happy-harness-pending-attachment');
});

test('Happy Harness failed local send stays visible with a retry affordance', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?failed=1');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    const pending = page.getByTestId('happy-harness-pending-message');
    await expect(pending).toContainText('This message could not leave the machine.');
    const retry = page.getByTestId('user-message-retry-fixture-failed-user');
    await expect(retry).toBeVisible();
    await expect(retry).toContainText('Failed to send');
    await screenshot(page, 'happy-harness-failed-send');
});

test('Happy Harness transcript renders a failure card with its action', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?failure=1');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    const failureCard = page.locator('[data-testid^="agent-failure-"]').first();
    await expect(failureCard).toBeVisible();
    await expect(failureCard).toContainText('Error: The model request failed.');
    await expect(page.locator('[data-testid^="agent-failure-action-"]').first()).toBeVisible();
    await screenshot(page, 'happy-harness-failure');
});

test('Happy Harness transcript renders a pending Agent API question card', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?question=1');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    const card = page.getByTestId('happy-harness-question-q1');
    await expect(card).toBeVisible();
    await expect(card).toContainText('Choose one reviewer for the cache change.');
    await expect(card).toContainText('Who should review this change?');
    await expect(page.getByTestId('happy-harness-question-option-reviewer-0')).toBeVisible();
    await page.getByTestId('happy-harness-question-option-reviewer-0').click();
    await expect(page.getByTestId('happy-harness-question-option-reviewer-0')).toContainText('Steve');
    await expect(page.getByTestId('happy-harness-question-submit')).toBeVisible();
    await expect(page.getByTestId('live-turn-summary')).toContainText('Waiting for your answer');
    await screenshot(page, 'happy-harness-question');
});

test('Happy Harness transcript renders a pending tool permission question card', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-transcript?permission=1');
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible({ timeout: 60_000 });
    const card = page.getByTestId('happy-harness-question-permission-call');
    await expect(card).toBeVisible();
    await expect(card).toContainText('permission required');
    await expect(card).toContainText('npm test');
    await expect(card).toContainText("Yes, don't ask again for this tool");
    await page.getByTestId('happy-harness-question-option-permission-1').click();
    await expect(page.getByTestId('happy-harness-question-submit')).toBeVisible();
    await screenshot(page, 'happy-harness-permission');
});

test('Happy Harness child transcript shows pending steering and accepts a follow-up', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/happy-harness-subagent');
    await expect(page.getByTestId('happy-harness-subagent-fixture')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('happy-harness-transcript')).toBeVisible();
    await expect(page.getByTestId('happy-harness-pending-message')).toContainText('Also check the eviction path before you answer.');
    await expect(page.getByTestId('subagent-composer')).toBeVisible();
    await expect(page.getByTestId('subagent-composer-stop')).toBeVisible();
    await page.getByTestId('subagent-composer-input').fill('Summarize the eviction path when you are done.');
    await page.getByTestId('subagent-composer-send').click();
    await expect(page.getByTestId('happy-harness-pending-message').filter({ hasText: 'Summarize the eviction path when you are done.' })).toBeVisible();
    await expect(page.getByTestId('subagent-composer-input')).toHaveValue('');
    await screenshot(page, 'happy-harness-subagent');
    await page.getByTestId('subagent-composer-stop').click();
    await expect(page.getByTestId('subagent-composer-stop')).toBeHidden();
    await page.getByTestId('subagent-composer-input').fill('One more follow-up after the stop.');
    await page.getByTestId('subagent-composer-send').click();
    await expect(page.getByTestId('subagent-composer-stop')).toBeVisible();
});

test('the CLI proxy machine-service section shows copyable URLs and keys', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/cli-proxy');
    await expect(page.getByTestId('dev-cli-proxy')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('machine-cli-proxy-status')).toContainText('Ready');
    await expect(page.getByTestId('machine-cli-proxy-endpoint-anthropic')).toContainText('Anthropic API');
    await expect(page.getByTestId('machine-cli-proxy-endpoint-anthropic')).toContainText('http://127.0.0.1:8317');
    await expect(page.getByTestId('machine-cli-proxy-endpoint-openai')).toContainText('http://127.0.0.1:8317/v1');
    await expect(page.getByTestId('machine-cli-proxy-key-key_1')).toContainText('Claude Code');
    await expect(page.getByTestId('machine-cli-proxy-key-key_1')).toContainText('hpy_demo_key_one');
    await expect(page.getByTestId('machine-cli-proxy-key-key_2')).toContainText('Codex CLI');
    await expect(page.getByTestId('machine-cli-proxy-add-key')).toHaveCount(0);
    await screenshot(page, 'dev-cli-proxy');
});

test('the isolated context can open a dev page', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/timeline-demo');
    await expect(page.getByTestId('task-list-view')).toBeVisible({ timeout: 60_000 });
    await screenshot(page, 'timeline-demo');
});

test('the right sidebar hosts the session, files and diff panes as tabs', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/');

    await devSessionRow(page).click();
    const inspector = page.getByTestId('session-inspector');
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    await expect(inspector).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(300);

    for (const tab of ['activity', 'session', 'files', 'diff']) {
        await expect(page.getByTestId(`inspector-tab-${tab}`)).toBeVisible();
    }
    const inspectorBox = await inspector.boundingBox();
    const contentBox = await page.getByTestId('desktop-content-card').boundingBox();
    expect(inspectorBox).not.toBeNull();
    expect(contentBox).not.toBeNull();
    // The pane ends at the content card's inner right edge.
    expect(Math.round(inspectorBox!.x + inspectorBox!.width)).toBe(Math.round(contentBox!.x + contentBox!.width));

    await page.getByTestId('inspector-tab-session').click();
    const sessionPanel = page.getByTestId('inspector-session');
    await expect(sessionPanel).toBeVisible();
    // macOS resolves /tmp to /private/tmp; the fixture may carry either spelling.
    await expect(
        sessionPanel.getByText(/^\/(private\/)?tmp\/happy-dev-session$/),
    ).toBeVisible();

    await page.getByTestId('inspector-tab-files').click();
    await expect(page.getByTestId('inspector-files')).toBeVisible();

    await page.getByTestId('inspector-tab-diff').click();
    await expect(page.getByTestId('inspector-diff')).toBeVisible();
    await expect(page.getByText('Select a changed file to see its diff')).toBeVisible();

    await page.getByTestId('inspector-tab-activity').click();
    await expect(page.getByTestId('session-activity-rail')).toBeVisible();

    // Closing is remembered too; opening again and reloading keeps it open, so a Tauri/Metro
    // reload no longer hides the sidebar on every refresh.
    await page.getByTestId('session-activity-toggle').click();
    await expect(inspector).toHaveCount(0);
    await page.getByTestId('session-activity-toggle').click();
    await expect(inspector).toBeVisible({ timeout: 60_000 });
    await page.reload();
    await expect(page.getByTestId('session-inspector')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    await screenshot(page, 'inspector-tabs');
});

test('the inspector Files and Diff panes render their fixture', async ({ context, page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/inspector-fixture');

    await expect(page.getByText('Session inspector fixture')).toBeVisible({ timeout: 60_000 });
    const inspector = page.getByTestId('session-inspector');
    await expect(inspector).toBeVisible();
    const inspectorBox = await inspector.boundingBox();
    expect(inspectorBox).not.toBeNull();
    expect(Math.round(inspectorBox!.width)).toBe(280);

    const filesPanel = page.getByTestId('inspector-files');
    await expect(filesPanel).toBeVisible();

    // All files is the directory tree: root folders land open and a nested folder discloses.
    await expect(page.getByTestId('file-folder-src')).toBeVisible();
    await expect(page.getByTestId('file-folder-src/nested')).toBeVisible();
    await expect(page.getByTestId('file-entry-README.md')).toBeVisible();
    await page.getByTestId('file-folder-src/nested').click();
    await expect(page.getByTestId('file-entry-src/nested/deep.ts')).toBeVisible();

    // Search is part of the same browser and answers from the whole tree, flat.
    await page.getByTestId('file-browser-search').fill('deep');
    await expect(page.getByTestId('file-entry-src/nested/deep.ts')).toBeVisible();
    await expect(page.getByTestId('file-entry-README.md')).toHaveCount(0);
    await page.getByTestId('file-browser-search').fill('');

    // Changes is the same browser's flat scope; a changed file opens its diff.
    await page.getByTestId('file-browser-scope-changed').click();
    const changed = page.getByTestId('file-entry-src/app.tsx');
    await expect(changed).toBeVisible();
    await expect(page.getByTestId('file-entry-README.md')).toBeVisible();

    await changed.click();
    await expect(page.getByTestId('inspector-diff')).toBeVisible();
    await expect(page.getByText('+added from the inspector fixture')).toBeVisible();

    // The diff's line numbers are a fixed gutter computed from the hunk, not text embedded in
    // each row: an added row has only a new number, a removed row only an old one, and the
    // context row has both.
    await expect(page.getByTestId('diff-old-4')).toHaveText('');
    await expect(page.getByTestId('diff-new-4')).toHaveText('1');
    await expect(page.getByTestId('diff-old-5')).toHaveText('1');
    await expect(page.getByTestId('diff-new-5')).toHaveText('2');
    await expect(page.getByTestId('diff-old-6')).toHaveText('2');
    await expect(page.getByTestId('diff-new-6')).toHaveText('');
    const gutterBox = await page.getByTestId('diff-old-5').boundingBox();
    expect(gutterBox).not.toBeNull();
    expect(Math.round(gutterBox!.width)).toBe(30);
    // The inspector and the tool diff use one row rhythm; the message detail must not jump.
    const inspectorRow = await page.getByTestId('diff-row-5').boundingBox();
    expect(inspectorRow).not.toBeNull();
    expect(Math.round(inspectorRow!.height)).toBe(20);
    // Hunk bands are shared too: 20pt line + 6pt padding above and below.
    const hunkRow = await page.getByTestId('diff-row-3').boundingBox();
    expect(hunkRow).not.toBeNull();
    expect(Math.round(hunkRow!.height)).toBe(32);

    // The frame names what the patch does, and the diff keeps a wrap switch like the full file
    // screen.
    await expect(page.getByTestId('inspector-diff-state')).toHaveText('M');
    await expect(page.getByTestId('inspector-diff-stats')).toContainText('+1');
    await expect(page.getByTestId('inspector-diff-stats')).toContainText('-1');
    await page.getByTestId('inspector-diff-wrap').click();
    await expect(page.getByTestId('inspector-diff')).toBeVisible();

    await screenshot(page, 'inspector-files-diff');
});

test('a sub-agent opens as a read-only chat and falls back to the session channel', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await seedIsolatedAuth(context);
    await page.goto('/');

    const row = cacheSessionRow(page, 'happy-dev-subagent');
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    // The server-only fixture has no daemon; its canonical record drives the rail, and opening it
    // exercises the session-channel fallback for the transcript. Finished sub-agents stay
    // collapsed under their toggle so old history does not crowd the live work.
    const rail = page.getByTestId('session-activity-rail');
    await expect(rail).toBeVisible({ timeout: 60_000 });
    const finishedToggle = page.getByTestId('session-activity-finished-toggle');
    await expect(finishedToggle).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('session-activity-subagent-e13niel3tbs7hwpvlpbjojb2')).toHaveCount(0);
    await finishedToggle.click();
    const subagentRow = page.getByTestId('session-activity-subagent-e13niel3tbs7hwpvlpbjojb2');
    await expect(subagentRow).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('session-activity-subagent-meta-e13niel3tbs7hwpvlpbjojb2')).toContainText('Completed');
    await expect(page.getByTestId('session-activity-subagent-meta-e13niel3tbs7hwpvlpbjojb2')).toContainText('4s');
    await screenshot(page, 'subagent-rail');

    await subagentRow.click();
    await expect(page.getByTestId('subagent-chat')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('subagent-meta-identity')).toContainText('Explore');
    await expect(page.getByTestId('subagent-meta-identity')).toContainText('claude-sonnet-4-5');
    const modelColor = await page.getByTestId('subagent-meta-model').evaluate((el) => getComputedStyle(el).color);
    const identityColor = await page.getByTestId('subagent-meta-identity').evaluate((el) => getComputedStyle(el).color);
    expect(modelColor).not.toBe(identityColor);
    await expect(page.getByTestId('subagent-model-fallback')).toContainText('claude-opus-5-5');
    await expect(page.getByTestId('subagent-model-fallback')).toContainText('claude-sonnet-4-5');
    await expect(page.getByTestId('subagent-meta-status')).toContainText('Completed');
    await expect(page.getByTestId('subagent-prompt')).toContainText('Audit the parser for edge cases');
    await expect(page.getByText('I am checking the parser edge cases.')).toBeVisible();
    await expect(page.getByTestId('subagent-read-only-note')).toContainText('Read-only conversation');
    await expect(page.getByText('Audit the parser', { exact: true }).last()).toBeVisible();
    // A child conversation is a read transcript: there is no composer, draft, send or abort.
    // The parent session stays mounted underneath the pushed route on web, so assert no visible
    // composer and none inside the sub-agent screen itself.
    await expect(page.getByTestId('subagent-chat').getByTestId('composer-input')).toHaveCount(0);
    await expect(page.locator('[data-testid="composer-input"]:visible')).toHaveCount(0);
    await expect(page.locator('[data-testid="composer-panel"]:visible')).toHaveCount(0);
    await screenshot(page, 'subagent-read-only-chat');

    await page.getByTestId('header-back').click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    // An id with no envelopes answers "no transcript", not a blank page, and keeps the read-only
    // frame. (Daemon absent and server channel present is the fixture's exact source decision.)
    const sessionId = page.url().split('/session/')[1]?.split('/')[0] ?? '';
    await page.goto(`/session/${sessionId}/agent/bqd8ej8zmbitmvmmuldhk2yu`);
    await expect(page.getByTestId('subagent-empty')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('subagent-empty')).toContainText('No transcript yet');
    await expect(page.getByTestId('subagent-read-only-note')).toBeVisible();
    await expect(page.locator('[data-testid="composer-input"]:visible')).toHaveCount(0);
    await screenshot(page, 'subagent-empty');
});

test('session status marks show the background glyph only beside idle rows and keep the unread dot', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/session-status');

    await expect(page.getByTestId('status-fixture-background')).toBeVisible({ timeout: 60_000 });

    // Background-only work carries the glyph in the blue-dot slot, at the same size as the unread
    // dot; a session with a foreground turn keeps its marquee instead; the goal no longer draws
    // in a session row at all.
    const backgroundGlyph = page.getByTestId('session-background-fixture-background');
    const unreadDot = page.getByTestId('session-unread-fixture-unread');
    await expect(backgroundGlyph).toBeVisible();
    await expect(unreadDot).toBeVisible();
    const backgroundBox = await backgroundGlyph.boundingBox();
    const unreadBox = await unreadDot.boundingBox();
    expect(backgroundBox).not.toBeNull();
    expect(unreadBox).not.toBeNull();
    expect(Math.abs(backgroundBox!.width - unreadBox!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(backgroundBox!.height - unreadBox!.height)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('session-background-fixture-working')).toHaveCount(0);
    // The unread dot and the background glyph are independent marks; both can show together.
    await expect(page.getByTestId('session-background-fixture-both')).toBeVisible();
    await expect(page.getByTestId('session-unread-fixture-both')).toBeVisible();
    await expect(page.getByTestId('status-fixture-goal').locator('svg')).toHaveCount(0);
    await screenshot(page, 'session-status-fixture');
});

test('the activity rail fixture keeps its sections in order', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/activity-rail-demo');

    await expect(page.getByText('Activity rail fixture')).toBeVisible({ timeout: 60_000 });
    const changes = page.getByTestId('session-activity-changes');
    const goal = page.getByText('Ship a vendor-only V79 graph', { exact: false });
    const task = page.getByText('Bake the vendor kernels', { exact: false });
    const subagent = page.getByText('Audit the V79 profile', { exact: false });
    await expect(changes).toBeVisible();
    await expect(goal).toBeVisible();
    await expect(task).toBeVisible();
    await expect(subagent).toBeVisible();
    // A paused child is not running: it stays out of the highlighted group and says so.
    await expect(page.getByTestId('session-activity-subagent-demo-agent-paused')).toBeVisible();
    await expect(page.getByTestId('session-activity-subagent-meta-demo-agent-paused')).toContainText('Paused');
    // Finished history is tucked behind its own toggle rather than expanding the rail.
    const finished = page.getByText('Summarize the old results', { exact: false });
    await expect(page.getByTestId('session-activity-finished-toggle')).toBeVisible();
    await expect(finished).toHaveCount(0);

    const changesBox = await changes.boundingBox();
    const goalBox = await goal.boundingBox();
    const taskBox = await task.boundingBox();
    const subagentBox = await subagent.boundingBox();
    expect(changesBox).not.toBeNull();
    expect(goalBox).not.toBeNull();
    expect(taskBox).not.toBeNull();
    expect(subagentBox).not.toBeNull();
    // Stable sections lead, agents follow the goal, and background tasks sit below them.
    expect(changesBox!.y).toBeLessThan(goalBox!.y);
    expect(goalBox!.y).toBeLessThan(subagentBox!.y);
    expect(subagentBox!.y).toBeLessThan(taskBox!.y);
    // Finished agents stay with the agent group, not below unrelated background work.
    const finishedToggleBox = await page.getByTestId('session-activity-finished-toggle').boundingBox();
    expect(finishedToggleBox).not.toBeNull();
    expect(finishedToggleBox!.y).toBeLessThan(taskBox!.y);

    await page.getByTestId('session-activity-finished-toggle').click();
    await expect(finished).toBeVisible();

    // The rail is a sidebar: fixed width, pinned to the right edge, independent of the centred
    // conversation column. This is the layout contract the fixture exists to protect.
    const rail = page.getByTestId('session-activity-rail');
    const railBox = await rail.boundingBox();
    const contentBox = await page.getByTestId('desktop-content-card').boundingBox();
    expect(railBox).not.toBeNull();
    expect(contentBox).not.toBeNull();
    expect(Math.round(railBox!.width)).toBe(288);
    expect(Math.round(railBox!.x + railBox!.width)).toBe(Math.round(contentBox!.x + contentBox!.width));

    await screenshot(page, 'activity-rail-fixture');
});

test('a reader away from latest can jump back with the round button', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');
    await openCacheSession(page, 'happy-dev-cache-claude');
    await expect(page.getByText('happy-dev-cache-claude message 0259', { exact: true })).toBeVisible({ timeout: 60_000 });

    await scrollChatToOlder(page, 1);
    const jump = page.getByTestId('jump-latest');
    await expect(jump).toBeVisible();
    const box = await jump.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.round(box!.width)).toBe(32);
    expect(Math.round(box!.height)).toBe(32);
    await jump.click();
    await expect(jump).toHaveCount(0);
    await expect.poll(async () => page.getByTestId('chat-list').evaluate((element) => element.scrollTop), { timeout: 5_000 })
        .toBeLessThan(24);
    await expect(jump).toHaveCount(0);
    await screenshot(page, 'chat-jump-latest');
});

test('the Codex cache is written and survives a reload', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');

    const sessionId = await openCacheSession(page, 'happy-dev-cache-codex');
    await expect(page.getByText('happy-dev-cache-codex message 0159', { exact: true })).toBeVisible({ timeout: 60_000 });
    // The fetch writes the cache after the page settles; the debounce is 1.5s.
    await page.waitForTimeout(3_000);
    await expect.poll(async () => (await cachedState(page, sessionId)).count, { timeout: 15_000 })
        .toBeGreaterThan(0);

    await page.reload();
    await openCacheSession(page, 'happy-dev-cache-codex');
    // Reopening must paint from the rows on disk; the network may answer too, but the message
    // has to be there either way.
    await expect(page.getByText('happy-dev-cache-codex message 0159', { exact: true })).toBeVisible({ timeout: 60_000 });
    await screenshot(page, 'cache-codex-reload');
});

test('the Claude cache hydrates with the message channel unavailable', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');

    const sessionId = await openCacheSession(page, 'happy-dev-cache-claude');
    await expect(page.getByText('happy-dev-cache-claude message 0259', { exact: true })).toBeVisible({ timeout: 60_000 });
    // Wait for the save to finish, not merely for the fetch to paint: cache-first needs both the
    // rows and the coverage edge the same save writes after them.
    await expect.poll(async () => (await cachedState(page, sessionId)).coverage, { timeout: 15_000 })
        .toBeGreaterThan(0);

    // From here the App may only read what it wrote. Assets still load from the dev server; the
    // session's message reads are refused, which is the offline/cold-start shape the cache exists
    // for.
    await context.route('**/v3/sessions/*/messages*', (route) => route.abort());
    await page.reload();
    await openCacheSession(page, 'happy-dev-cache-claude');

    await expect(page.getByText('happy-dev-cache-claude message 0259', { exact: true })).toBeVisible({ timeout: 30_000 });
    await screenshot(page, 'cache-claude-offline');
});

test('the Claude cache serves scrollback without the message channel', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/');

    await openCacheSession(page, 'happy-dev-cache-claude');
    await expect(page.getByText('happy-dev-cache-claude message 0259', { exact: true })).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(3_000);

    // The first read saved the newest hundred messages. Block the channel and reopen: the
    // newest sixty hydrate, and the rows behind them are only reachable through cache-first
    // paging. Message 0180 is outside the hydrated window but inside the saved coverage.
    await context.route('**/v3/sessions/*/messages*', (route) => route.abort());
    await page.reload();
    await openCacheSession(page, 'happy-dev-cache-claude');
    await expect(page.getByText('happy-dev-cache-claude message 0259', { exact: true })).toBeVisible({ timeout: 30_000 });
    // Let hydration finish laying out the virtualized list before driving its scroll position;
    // an early scroll can be absorbed by the first render.
    await page.waitForTimeout(2_000);

    await scrollUntilMounted(page, 'happy-dev-cache-claude message 0180');
    await expect(page.getByText('happy-dev-cache-claude message 0180', { exact: true })).toHaveCount(1);
    await screenshot(page, 'cache-claude-offline-scrollback');
});

test('a 2,000-message session opens and scrolls without losing the window', async ({ context, page }) => {
    test.skip(process.env.HAPPY_DEV_LOOP_LARGE !== '1', 'run with HAPPY_DEV_LOOP_LARGE=1 to seed and measure');
    await seedIsolatedAuth(context);
    await page.goto('/');
    const openedAt = Date.now();
    const sessionId = await openCacheSession(page, 'happy-dev-large');
    const openedMs = Date.now() - openedAt;
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible();
    const list = page.getByTestId('chat-list');
    const scrolls: number[] = [];
    let deepest = 2000;
    const messageIndices = async (): Promise<number[]> => (await page
        .locator('text=/happy-dev-large message [0-9]{4}/')
        .allTextContents())
        .map((text) => Number((text.match(/([0-9]{4})/) ?? [])[1]))
        .filter((value) => !Number.isNaN(value));
    for (let round = 0; round < 60; round += 1) {
        const started = Date.now();
        // Two scrolls with a layout turn between: the first reaches the current end and
        // starts the page; the second reaches the end the newly prepended page created.
        await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        await page.waitForTimeout(200);
        await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        await page.waitForTimeout(300);
        scrolls.push(Date.now() - started);
        const visible = await messageIndices();
        if (visible.length > 0) {
            deepest = Math.min(deepest, ...visible);
        }
    }
    console.log(`LARGE SESSION ${sessionId}: open=${openedMs}ms deepest=${deepest} scrolls=${scrolls.join(',')}ms`);
    // More than one older page must have loaded. Before the seq fix, the window stalled at
    // 1800 after the first older page because the boundary had no server cursor.
    expect(deepest).toBeLessThanOrEqual(1700);
});

test('the new-session target keeps one stable summary and its block reason', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/new-session-target?state=offline');

    const target = page.getByTestId('new-session-target');
    await expect(target).toBeVisible();
    await expect(page.getByTestId('new-session-target-path')).toHaveText('~/Projects/happy');
    await expect(page.getByTestId('new-session-blocked')).toHaveCount(1);
    // The summary is a full-width row, not a chip that moves with the composer.
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(300);
});

test('the new-session places follow the new iOS row layout', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/new-session-config?state=offline');

    await expect(page.getByTestId('new-session-config')).toBeVisible();
    await expect(page.getByTestId('new-session-row-machine')).toBeVisible();
    await expect(page.getByTestId('new-session-row-path')).toBeVisible();
    await expect(page.getByTestId('new-session-row-worktree')).toBeVisible();
    await expect(page.getByTestId('new-session-row-agent')).toBeVisible();
    const machine = await page.getByTestId('new-session-row-machine').boundingBox();
    expect(machine).not.toBeNull();
    // App Store `NewWorkMenuRow`: a 44pt capsule, 256 wide.
    expect(machine!.height).toBeCloseTo(44, 0);
    expect(machine!.width).toBeCloseTo(256, 0);
});

test('the new-session composer is the App Store compose screen, not a page shell', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    // Web always renders the desktop split: the modal covers the list's panel.
    await page.setViewportSize({ width: 700, height: 900 });
    await page.goto('/new');

    const dialog = page.getByTestId('new-session-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('new-session-back')).toBeVisible();
    await expect(page.getByTestId('new-session-composer')).toBeVisible();
    await expect(page.getByText('A session is an agent working in one folder on your computer, as if you had started it in a terminal.')).toBeVisible();

    const sidebar = await page.getByTestId('sidebar').boundingBox();
    expect(sidebar).not.toBeNull();
    const panelLeft = sidebar!.x + sidebar!.width;
    const panelWidth = 700 - panelLeft;

    // The target block is 256 wide, centred; its rows are 44pt capsules.
    const block = await page.getByTestId('new-session-block').boundingBox();
    expect(block).not.toBeNull();
    expect(block!.width).toBeCloseTo(256, 0);
    expect(block!.x + block!.width / 2).toBeCloseTo(panelLeft + panelWidth / 2, 0);

    const machine = await page.getByTestId('new-session-row-machine').boundingBox();
    expect(machine).not.toBeNull();
    expect(machine!.width).toBeCloseTo(256, 0);
    expect(machine!.height).toBeCloseTo(44, 0);
    await expect(page.getByTestId('new-session-row-machine-status')).toBeVisible();

    // Sandbox is one of the target rows, not a floating shield over the composer.
    const sandbox = page.getByTestId('new-session-row-sandbox');
    await expect(sandbox).toBeVisible();
    await expect(sandbox).toContainText('Off');
    await sandbox.click();
    const sandboxMenu = page.getByTestId('new-session-target-menu');
    await expect(sandboxMenu).toBeVisible();
    await sandboxMenu.getByText('Workspace', { exact: true }).click();
    await expect(sandbox).toContainText('Workspace');

    // The GUI capability is a session requirement, chosen here rather than as a restart mode.
    const desktopRequirement = page.getByTestId('new-session-row-desktop');
    await expect(desktopRequirement).toBeVisible();
    await expect(desktopRequirement).toContainText('No');
    await desktopRequirement.click();
    const desktopMenu = page.getByTestId('new-session-target-menu');
    await expect(desktopMenu).toBeVisible();
    await desktopMenu.getByTestId('target-menu-yes').click();
    await expect(desktopRequirement).toContainText('Yes');

    // The chat composer sits 12 in from the panel's edges, above the safe area.
    // Its card ends above the foot, which carries the permission chip.
    const composer = await page.getByTestId('composer-panel').boundingBox();
    expect(composer).not.toBeNull();
    expect(composer!.x).toBeCloseTo(panelLeft + 12, 0);
    expect(composer!.width).toBeCloseTo(panelWidth - 24, 0);
    expect(composer!.y + composer!.height).toBeGreaterThan(850);

    // New-session and chat share one composer foot: permission is a chip under
    // the card, not a gear inside it.
    await expect(page.getByTestId('composer-settings')).toHaveCount(0);
    const permission = await page.getByTestId('composer-permission').boundingBox();
    expect(permission).not.toBeNull();
    expect(permission!.y).toBeGreaterThan(composer!.y + composer!.height - 1);
    expect(permission!.y + permission!.height).toBeGreaterThan(880);

    await screenshot(page, 'new-session-dialog');

    // The back chevron leaves the compose screen.
    await page.getByTestId('new-session-back').click();
    await expect(dialog).toHaveCount(0);
});

test('Antigravity is an experimental harness with its own model fallback', async ({ context, page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/settings/features');
    await expect(page.getByText(/Experimental features enabled|Using stable features only/)).toBeVisible();
    // The setting is account-wide and another lane may have left it on; only flip it when off
    // and put it back before the test ends so the rest of the suite sees the original state.
    const wasDisabled = await page.getByText('Using stable features only').count() > 0;
    if (wasDisabled) {
        await page.getByTestId('settings-features-experiments').click();
    }
    await expect(page.getByText('Experimental features enabled')).toBeVisible();

    await page.goto('/new');
    await expect(page.getByTestId('new-session-dialog')).toBeVisible({ timeout: 60_000 });
    const agentRow = page.getByTestId('new-session-row-agent');
    await agentRow.click();
    await expect(page.getByText('Antigravity', { exact: true })).toBeVisible();
    await page.getByText('Antigravity', { exact: true }).click();

    await expect(agentRow).toContainText('Antigravity');
    // The pre-session catalog is Antigravity's, not the retired Gemini 2.5 fallback.
    await expect(page.getByTestId('composer-model-selector')).toContainText('Gemini 4 Neon');
    await screenshot(page, 'new-session-antigravity');

    if (wasDisabled) {
        await page.goto('/settings/features');
        await page.getByTestId('settings-features-experiments').click();
        await expect(page.getByText('Using stable features only')).toBeVisible();
    }
});

test('a profile can be changed to the Antigravity type', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    const profile = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'LLMCenter',
        environmentVariables: [],
        compatibility: { claude: false, codex: false, cursor: false, gemini: true },
        isBuiltIn: false,
        createdAt: 0,
        updatedAt: 0,
        version: '1.0.0',
    };
    await page.goto(`/new/pick/profile-edit?profileData=${encodeURIComponent(JSON.stringify(profile))}`);

    const picker = page.getByTestId('profile-agent-picker');
    await expect(picker).toBeVisible({ timeout: 60_000 });
    await expect(picker).toContainText('Gemini');
    await picker.click();
    await expect(page.getByTestId('profile-choice-menu-agy')).toBeVisible();
    await page.getByTestId('profile-choice-menu-agy').click();
    await expect(picker).toContainText('Antigravity');
    await screenshot(page, 'profile-antigravity-type');
});

test('an OAuth profile shows its signed-in state outside the Tauri editor', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    const profile = {
        id: '22222222-2222-4222-8222-222222222222',
        name: 'Codex Login',
        environmentVariables: [],
        compatibility: { claude: false, codex: true, cursor: false, gemini: false },
        codexConfig: {
            auth: {
                accountId: 'acct-codex',
                authJson: JSON.stringify({ happyCodexAuthReference: { accountId: 'acct-codex' } }),
                savedAt: 1,
                email: 'codex@example.com',
                planType: 'plus',
            },
        },
        isBuiltIn: false,
        createdAt: 0,
        updatedAt: 0,
        version: '1.0.0',
    };
    await page.goto(`/new/pick/profile-edit?profileData=${encodeURIComponent(JSON.stringify(profile))}`);

    await expect(page.getByText('Signed in', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('codex@example.com · plus')).toBeVisible();
    await expect(page.getByText('Sign in from the desktop app', { exact: false })).toHaveCount(0);
});

test('an Antigravity session uses its own model and effort scale', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/');
    const row = page
        .getByTestId('sessions-list')
        .locator('[data-testid^="session-row-"]')
        .filter({ hasText: 'happy-dev-agy' })
        .first();
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    // The header reads the selected model through metadata.models/currentModelCode even when
    // the session was created before the CLI published metadata.sessionModel.
    const headerModel = page.getByTestId('chat-model');
    await expect(headerModel).toContainText('Gemini 4 Neon');
    const headerTitle = await page.getByTestId('chat-title-glass').boundingBox();
    const headerModelBox = await headerModel.boundingBox();
    expect(headerTitle).not.toBeNull();
    expect(headerModelBox).not.toBeNull();
    expect(headerModelBox!.x).toBeGreaterThan(headerTitle!.x + headerTitle!.width);

    const selector = page.getByTestId('composer-model-selector');
    await expect(selector).toContainText('Gemini 4 Neon · High');

    // The menu advertises only the levels Antigravity published (low/high), not the shared scale.
    await selector.click();
    await expect(page.getByTestId('model-menu-effort')).toBeVisible();
    await page.getByTestId('model-menu-effort').click();
    await expect(page.getByTestId('effort-option-low')).toBeVisible();
    await expect(page.getByTestId('effort-option-high')).toBeVisible();
    await expect(page.getByTestId('effort-option-medium')).toHaveCount(0);
    await expect(page.getByTestId('effort-option-xhigh')).toHaveCount(0);
    await page.getByTestId('effort-option-low').click();
    await expect(selector).toContainText('Gemini 4 Neon · Low');

    // Antigravity has no ACP-level yolo; these are Happy-level modes the CLI enforces.
    await page.getByTestId('composer-permission').click();
    await expect(page.getByText('Safe YOLO', { exact: true })).toBeVisible();
    await expect(page.getByText('YOLO', { exact: true })).toBeVisible();
    await page.getByText('YOLO', { exact: true }).click();
    await expect(page.getByTestId('composer-permission')).toContainText('YOLO');
    await screenshot(page, 'session-antigravity-effort');

    const sessionId = page.url().split('/session/')[1]?.split(/[/?#]/)[0];
    expect(sessionId).toBeTruthy();
    await page.goto(`/session/${sessionId}/info`);
    await expect(page.getByTestId('session-info-tile-model')).toContainText('Gemini 4 Neon');
    await screenshot(page, 'session-info-antigravity-model');
});

test('the file viewer keeps a line gutter and a wrap switch', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/file-viewer');

    await expect(page.getByTestId('file-viewer-demo')).toBeVisible({ timeout: 60_000 });
    const gutter = page.getByTestId('file-line-gutter');
    await expect(gutter).toBeVisible();
    const lines = (await gutter.innerText()).split('\n');
    expect(lines.length).toBe(2000);
    expect(lines[0]).toBe('1');
    expect(lines[1999]).toBe('2000');

    await page.getByTestId('file-viewer-demo-wrap').click();
    await expect(page.getByText('Wrap: on')).toBeVisible();
    await expect(gutter).toHaveCount(0);

    await page.getByTestId('file-viewer-demo-wrap').click();
    await expect(gutter).toBeVisible();
    await screenshot(page, 'file-viewer-fixture');
});

test('diff text syntax-highlights, collapses long diffs and lists new files', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/diff-text');

    await expect(page.getByTestId('diff-text-demo')).toBeVisible({ timeout: 60_000 });
    const long = page.getByTestId('diff-text-long');
    await expect(long.locator('[data-testid^="diff-row-"]')).toHaveCount(5);
    await expect(long.getByTestId('diff-show-more')).toContainText('Show 7 more lines');
    await long.getByTestId('diff-show-more').click();
    await expect(long.locator('[data-testid^="diff-row-"]')).toHaveCount(12);
    await expect(long.getByTestId('diff-show-more')).toHaveCount(0);

    const single = page.getByTestId('diff-text-single-hunk');
    await expect(single).not.toContainText('@@');
    await page.getByTestId('diff-text-demo-toggle').click();
    await expect(single).toContainText('@@');

    const newFile = page.getByTestId('diff-text-new-file');
    await expect(newFile.locator('[data-testid^="diff-row-"]')).toHaveCount(2);
    await expect(newFile).toContainText('const first = 1;');
    await expect(newFile).not.toContainText('+const first');
    await expect(newFile).not.toContainText('@@');
    await screenshot(page, 'diff-text-fixture');
});

test('a requested file line shows in the header and scrolls the source to it', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/file-viewer?line=750&column=12');

    await expect(page.getByTestId('file-viewer-demo')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('file-viewer-demo-header')).toHaveText('demo.ts:750:12');
    // 20pt rows, 16pt content padding, two rows of lead: (750 - 1) * 20 + 16 - 40.
    const scroll = page.getByTestId('file-viewer-demo-scroll');
    await expect.poll(
        () => scroll.evaluate((element) => Math.round((element as HTMLElement).scrollTop)),
        { timeout: 10_000 },
    ).toBe(14956);
    await screenshot(page, 'file-viewer-line-focus');
});

test('the diff view keeps fixed old and new number columns', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/diff-view');

    await expect(page.getByTestId('diff-view-demo')).toBeVisible({ timeout: 60_000 });
    const oldNumbers = page.locator('[data-testid^="diffview-old-"]');
    const newNumbers = page.locator('[data-testid^="diffview-new-"]');
    expect((await oldNumbers.allTextContents()).filter(Boolean)).toEqual(['1', '2', '3']);
    expect((await newNumbers.allTextContents()).filter(Boolean)).toEqual(['1', '2', '3', '4']);

    // The columns are a gutter, not padded text: a fixed width on every row.
    const firstOld = await oldNumbers.first().boundingBox();
    expect(firstOld).not.toBeNull();
    // The same column width and row height the file/inspector diff gutter uses.
    expect(Math.round(firstOld!.width)).toBe(30);
    const toolRow = await page.getByTestId('diffview-row-0-0').boundingBox();
    expect(toolRow).not.toBeNull();
    expect(Math.round(toolRow!.height)).toBe(20);

    await page.getByTestId('diff-view-demo-wrap').click();
    await expect(page.getByText('Wrap: on')).toBeVisible();
    await expect(page.getByTestId('diff-view-demo')).toBeVisible();
    await screenshot(page, 'diff-view-fixture');

    // The same gutter and row metrics in the dark theme, from the same tokens.
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await expect(page.getByTestId('diff-view-demo')).toBeVisible({ timeout: 60_000 });
    const darkOld = page.locator('[data-testid^="diffview-old-"]').first();
    await expect(darkOld).toBeVisible();
    expect(Math.round((await darkOld.boundingBox())!.width)).toBe(30);
    const darkRow = await page.getByTestId('diffview-row-0-0').boundingBox();
    expect(darkRow).not.toBeNull();
    expect(Math.round(darkRow!.height)).toBe(20);
    await screenshot(page, 'diff-view-fixture-dark');
});

test('a tool row opens its diff detail', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/');
    await devSessionRow(page).click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

    // The settled turn folds its traces; the fixture's Edit call is the row behind that toggle.
    const traces = page.getByTestId('agent-turn-traces');
    await expect(traces).toBeVisible({ timeout: 30_000 });
    await traces.click();
    const toolRow = page.getByTestId('tool-call-dev-loop-edit-1');
    await expect(toolRow).toBeVisible({ timeout: 30_000 });
    await toolRow.click();

    // The row opens the message detail, whose Edit view is the full diff frame.
    const detail = page.getByTestId('diff-detail');
    await expect(detail).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('tool-header-title')).toHaveText('demo.ts');
    const oldNumbers = page.locator('[data-testid^="diffview-old-"]');
    const newNumbers = page.locator('[data-testid^="diffview-new-"]');
    await expect(oldNumbers.first()).toBeVisible();
    expect(await oldNumbers.count()).toBeGreaterThan(0);
    expect(await newNumbers.count()).toBeGreaterThan(0);
    // Same fixed number column and row height as the inspector and file diff frames.
    expect(Math.round((await oldNumbers.first().boundingBox())!.width)).toBe(30);
    const rowBox = await page.locator('[data-testid^="diffview-row-"]').first().boundingBox();
    expect(rowBox).not.toBeNull();
    expect(Math.round(rowBox!.height)).toBe(20);
    await screenshot(page, 'diff-tool-detail');
});

test('Write details draw a new file as a listing with a NEW +N badge', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/tool-detail?kind=write');

    await expect(page.getByTestId('diff-detail')).toBeVisible({ timeout: 60_000 });
    const badge = page.getByTestId('tool-new-file-badge');
    await expect(badge).toContainText('NEW');
    await expect(page.getByTestId('tool-new-file-badge-count')).toHaveText('+3');

    const firstRow = page.getByTestId('diffview-row-0-0');
    await expect(firstRow).toContainText('let cache = Cache()');
    await expect(firstRow).not.toContainText('+');
    await expect(page.getByTestId('diffview-old-0-0')).toHaveText('');
    await expect(page.getByTestId('diffview-new-0-0')).toHaveText('1');
    await expect(page.getByTestId('diffview-old-0-2')).toHaveText('');
    await expect(page.getByTestId('diffview-new-0-2')).toHaveText('3');
    await screenshot(page, 'tool-detail-web-write-new-file');
});

test('the Codex tool fixture keeps command, patch, and image rows readable', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/tools2');

    await expect(page.getByTestId('tool-views-demo')).toBeVisible({ timeout: 60_000 });
    await page.getByText('Codex Tools', { exact: true }).click();

    const command = page.getByTestId('tool-call-codex-exec-1');
    const patch = page.getByTestId('tool-call-codex-patch-1');
    const image = page.getByTestId('tool-call-codex-image-1');
    await expect(command).toBeVisible();
    await expect(patch).toBeVisible();
    await expect(image).toBeVisible();
    await expect(command).toContainText('printf codex-ok');
    await expect(patch).toContainText('src/a.ts +1');
    await expect(image).toContainText('/tmp/pixel.png');
    const imagePreview = page.getByTestId('tool-call-codex-image-1-image-preview');
    await expect(imagePreview).toBeVisible();
    await imagePreview.scrollIntoViewIfNeeded();

    for (const row of [command, patch, image]) {
        const box = await row.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.width).toBeGreaterThan(200);
        expect(box!.height).toBeGreaterThan(20);
    }
    await screenshot(page, 'codex-tool-views');
});

test('file attachment events render as bare attachments instead of tool cards', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/tools2');

    await expect(page.getByTestId('tool-views-demo')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('dev-tool-filter-files').click();

    const image = page.getByTestId('file-attachment-demo-image');
    const imageEl = page.getByTestId('file-attachment-demo-image-image');
    const doc = page.getByTestId('file-attachment-demo-doc');
    await expect(image).toBeVisible();
    await expect(page.getByTestId('file-attachment-demo-image-name')).toHaveText('photo.png');
    await expect(page.getByTestId('file-attachment-demo-doc-name')).toHaveText('report.pdf');
    await expect(doc).toContainText('1 KB');
    await expect(page.getByText('demo-image-ref')).toHaveCount(0);

    const box = await imageEl.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.round(box!.width)).toBe(160);
    expect(Math.round(box!.height)).toBe(120);
    // The dev fixture has no blob key for this session, so the image shows its failed state
    // with an explicit retry rather than a silent blank box.
    await expect(page.getByTestId('file-attachment-demo-image-failed')).toBeVisible();
    await expect(page.getByTestId('file-attachment-demo-image-retry')).toBeVisible();

    await doc.scrollIntoViewIfNeeded();
    await doc.click();
    await expect(page.getByTestId('file-attachment-demo-doc-status')).toContainText('Download failed');
    await expect(page.getByTestId('file-attachment-demo-doc-action')).toContainText('Retry');
    await screenshot(page, 'file-attachments');
});

test('compact tool activity verbs follow stopped, input, wait and web states', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/tools2');

    await expect(page.getByTestId('tool-views-demo')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('dev-tool-activity-verbs').click();

    const wait = page.getByTestId('tool-call-activity-wait');
    const typed = page.getByTestId('tool-call-activity-typed');
    const searched = page.getByTestId('tool-call-activity-searched');
    const fetched = page.getByTestId('tool-call-activity-fetched');
    const stopped = page.getByTestId('tool-call-activity-stopped');
    const spawned = page.getByTestId('tool-call-activity-spawn');
    const createTask = page.getByTestId('tool-call-activity-create-task');
    const listTasks = page.getByTestId('tool-call-activity-list-tasks');
    const codexPatch = page.getByTestId('tool-call-activity-codex-patch');
    const mcp = page.getByTestId('tool-call-activity-mcp');
    const sendMessage = page.getByTestId('tool-call-activity-send-message');
    const unknown = page.getByTestId('tool-call-activity-unknown');
    await expect(wait).toContainText('Waiting');
    await expect(wait).toContainText('for 30 seconds');
    await expect(page.getByTestId('tool-call-activity-wait-still-glyph')).toBeVisible();
    await expect(page.getByTestId('tool-call-activity-wait-spinner')).toHaveCount(0);
    await expect(typed).toContainText('Typed');
    await expect(typed).toContainText('y');
    await expect(typed).not.toContainText('session 7');
    await expect(searched).toContainText('Searched');
    await expect(searched).toContainText('swift tool verbs');
    await expect(fetched).toContainText('Fetched');
    await expect(fetched).toContainText('example.com');
    await expect(stopped).toContainText('Stopped');
    await expect(stopped).toContainText('/demo/secret.txt');
    await expect(page.getByTestId('tool-call-activity-stopped-status-glyph')).toBeVisible();
    await expect(spawned).toContainText('Spawned');
    await expect(spawned).toContainText('Explore the cache');
    await expect(spawned).not.toContainText('Sonnet');
    await expect(createTask).toContainText('Create task');
    await expect(createTask).not.toContainText('Spawning');
    await expect(listTasks).toContainText('List tasks');
    await expect(listTasks).not.toContainText('list_tasks');
    await expect(mcp).toContainText('linear · create_issue');
    await expect(sendMessage).toContainText('Send agent message');
    await expect(sendMessage).toContainText('Share findings');
    const textShort = page.getByTestId('tool-call-activity-text-short');
    await expect(textShort).toContainText('Share short');
    await expect(textShort).not.toContainText('Share findings');
    await textShort.scrollIntoViewIfNeeded();
    await screenshot(page, 'activity-tool-summary');
    await expect(page.getByTestId('tool-call-activity-codex-patch-added')).toHaveText('+2');
    await expect(page.getByTestId('tool-call-activity-codex-patch-deleted')).toHaveText('−1');
    await expect(unknown).toContainText('Send agent message');
    await expect(unknown).not.toContainText('Used');
    const writeRow = page.getByTestId('tool-call-activity-write');
    await expect(writeRow).toContainText('Wrote');
    await expect(writeRow).toContainText('new.ts');
    await expect(page.getByTestId('tool-call-activity-write-added')).toHaveText('+2');
    await expect(page.getByTestId('tool-call-activity-write-open-file')).toBeVisible();
    await expect(page.getByTestId('tool-call-activity-wait-open-file')).toHaveCount(0);
    const editMissing = page.getByTestId('tool-call-activity-edit-missing');
    await expect(editMissing).toContainText('Editing');
    await expect(editMissing).toContainText('a file');
    await editMissing.scrollIntoViewIfNeeded();
    await screenshot(page, 'activity-write-verbs');
    const createArtifact = page.getByTestId('tool-call-activity-create-artifact');
    await expect(createArtifact).toContainText('Created');
    await expect(createArtifact).toContainText('Voice waveform');
    await createArtifact.scrollIntoViewIfNeeded();
    await screenshot(page, 'activity-artifact-verbs');
    const preview = page.getByTestId('tool-call-activity-image-image-preview');
    await expect(preview).toBeVisible();
    await preview.scrollIntoViewIfNeeded();
    await expect(page.getByTestId('tool-call-activity-image-image-preview-image')).toBeVisible();
    await screenshot(page, 'activity-image-preview');
    await screenshot(page, 'activity-verbs');
});

test('a file-tool activity row opens the session file viewer', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/tools2');

    await expect(page.getByTestId('tool-views-demo')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('dev-tool-activity-verbs').click();
    const openFile = page.getByTestId('tool-call-activity-write-open-file');
    await openFile.scrollIntoViewIfNeeded();
    await expect(openFile).toBeVisible();
    await openFile.click();
    await expect(page).toHaveURL(/\/session\/dev-tools2\/file\?path=/);
});

test('Read, Glob and Grep details show structured arguments and results', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=read');
    await expect(page.getByTestId('read-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('read-tool-file')).toContainText('Cache.swift');
    await expect(page.getByTestId('read-tool-lines')).toHaveText('100–102 / 240');
    await expect(page.getByTestId('read-tool-content')).toContainText('let cache = Cache()');
    await expect(page.getByTestId('read-tool-truncated')).toBeVisible();
    await screenshot(page, 'tool-detail-web-read');

    await page.goto('/dev/tool-detail?kind=glob');
    await expect(page.getByTestId('search-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('search-tool-pattern')).toContainText('src/**/*.ts');
    await expect(page.getByTestId('search-tool-facts')).toContainText('/demo');
    await expect(page.getByTestId('search-tool-facts')).toContainText('2');
    await expect(page.getByTestId('search-tool-found')).toContainText('/demo/src/a.ts');
    await expect(page.getByTestId('search-tool-truncated')).toHaveCount(0);
    await screenshot(page, 'tool-detail-web-glob');

    await page.goto('/dev/tool-detail?kind=grep');
    await expect(page.getByTestId('search-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('search-tool-pattern')).toContainText('TODO');
    await expect(page.getByTestId('search-tool-facts')).toContainText('*.ts');
    await expect(page.getByTestId('search-tool-facts')).toContainText('content');
    await expect(page.getByTestId('search-tool-found')).toContainText('src/a.ts:10:TODO first');
    await expect(page.getByTestId('search-tool-truncated')).toBeVisible();
    await screenshot(page, 'tool-detail-web-grep');

    await page.goto('/dev/tool-detail?kind=read-absolute&root=/demo');
    await expect(page.getByTestId('read-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('read-tool-file')).toHaveText('Cache.swift');
});

test('shell control details show the shell state and typed input', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=shell-control');
    await expect(page.getByTestId('shell-control-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('tool-header-title')).toHaveText('Sending input to shell (7)');
    await expect(page.getByTestId('shell-control-command')).toContainText('Sending input to shell (7)');
    await expect(page.getByTestId('shell-control-input')).toContainText('Input');
    await expect(page.getByTestId('shell-control-input')).toContainText('y');
    await screenshot(page, 'tool-detail-web-shell-control');
});

test('tool detail headers prefer provider titles and terminal commands', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=read-named');
    await expect(page.getByTestId('tool-header-title')).toHaveText('Read the config');
    await expect(page.getByTestId('read-tool-full')).toBeVisible({ timeout: 60_000 });
    await screenshot(page, 'tool-detail-web-named-header');

    await page.goto('/dev/tool-detail?kind=bash');
    await expect(page.getByTestId('tool-header-title')).toHaveText('ls -la');
    await expect(page.getByTestId('tool-header-title')).not.toContainText('List files');
    await screenshot(page, 'tool-detail-web-terminal-header');

    await page.goto('/dev/tool-detail?kind=mcp');
    await expect(page.getByTestId('tool-header-title')).toHaveText('MCP: Linear Create Issue');
    await expect(page.getByTestId('mcp-full')).toBeVisible();
    await expect(page.getByTestId('mcp-full-title')).toHaveText('MCP: Linear Create Issue');
    await expect(page.getByTestId('mcp-full-input')).toContainText('core');
    await expect(page.getByTestId('mcp-result-line-4')).toContainText('result 4');
    await expect(page.getByTestId('mcp-result-line-5')).toHaveCount(0);
    await expect(page.getByTestId('mcp-result-more')).toContainText('2');
    await page.goto('/dev/tool-detail?kind=unknown');
    await expect(page.getByTestId('tool-header-title')).toHaveText('Read agent history');
    await page.goto('/dev/tool-detail?kind=unknown-titled');
    await expect(page.getByTestId('tool-header-title')).toHaveText('Deploy preview');
    await expect(page.getByTestId('tool-full-description')).toContainText('Deploy preview');
    await screenshot(page, 'tool-detail-web-unknown-header');
});

test('Skill details show the skill name and arguments', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=skill');
    await expect(page.getByTestId('skill-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('skill-name')).toHaveText('pdf');
    await expect(page.getByTestId('skill-args')).toHaveText('--pages 1-3');
    await screenshot(page, 'tool-detail-web-skill');
});

test('Task tracking and ScheduleWakeup details show their state', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=task');
    await expect(page.getByTestId('task-tracker-view')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('task-tracker-item')).toContainText('#4 Fix the cache invalidation');
    await screenshot(page, 'tool-detail-web-task');

    await page.goto('/dev/tool-detail?kind=wakeup');
    await expect(page.getByTestId('schedule-wakeup-view')).toBeVisible({ timeout: 60_000 });
    await screenshot(page, 'tool-detail-web-wakeup');
});

test('a failed Task detail shows its error outcome', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=task-error');
    await expect(page.getByTestId('tool-full-outcome-error')).toContainText('Subagent failed to start');
    await screenshot(page, 'tool-detail-web-task-error');
});

test('Gemini execute details show the command, output, stderr and cwd', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=execute');
    await expect(page.getByTestId('gemini-execute-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('tool-header-title')).toHaveText('rm a');
    const view = page.getByTestId('gemini-execute-full');
    await expect(view).toContainText('rm a');
    await expect(view).toContainText('removed');
    await expect(view).toContainText('warning: x');
    await expect(view).toContainText('/w');
    await expect(view).toContainText('x (y');
    await screenshot(page, 'tool-detail-web-execute');
});

test('CodexPatch details show each file as a diff', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=codex-patch');
    await expect(page.getByTestId('apply-patch-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('apply-patch-file-0')).toContainText('a.ts');
    await expect(page.getByTestId('apply-patch-diff-0')).toContainText('new');
    await expect(page.getByTestId('apply-patch-file-1')).toContainText('b.ts');
    await expect(page.getByTestId('apply-patch-diff-1')).toContainText('# B');
    await expect(page.getByTestId('tool-full-outcome-output')).toContainText('completed');
    await screenshot(page, 'tool-detail-web-codex-patch');
});

test('a running wait shows Waiting in the live turn', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=waiting');

    const summary = page.getByTestId('live-turn-summary');
    await expect(summary).toBeVisible({ timeout: 60_000 });
    await expect(summary).toContainText('Waiting');
    await expect(summary).not.toContainText('Calling tools');
    await expect(page.getByTestId('tool-call-waiting-wait')).toContainText('Waiting');
    await expect(page.getByTestId('tool-call-waiting-wait-subject')).toHaveText('for 30 seconds');
    await screenshot(page, 'turnfold-baseline-web-waiting');
});

test('a mixed tool run summarizes localized section kinds', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=mixed-summary');

    const summary = page.getByTestId('tool-section-summary');
    await expect(summary).toBeVisible({ timeout: 60_000 });
    await expect(summary).toContainText('Searched');
    await expect(summary).toContainText('Fetched');
    await expect(summary).toContainText('Typed');
    await expect(summary).toContainText('Waited');
    await screenshot(page, 'turnfold-baseline-web-mixed-summary');
});

test('a failure whose prompt is outside the window still offers Retry', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/turn-fold-baseline?state=outside-failure');

    const failure = page.getByTestId('agent-failure-outside-failure-error');
    await expect(failure).toBeVisible({ timeout: 60_000 });
    const action = page.getByTestId('agent-failure-action-outside-failure-error');
    await expect(action).toHaveText('Retry');
    await action.click();
    await expect(page.getByTestId('turn-fold-baseline-last-action'))
        .toHaveText('retry:outside-failure-error:');
    await expect(page.getByTestId('agent-failure-resolution-outside-failure-error')).toContainText('Retried');
    await screenshot(page, 'turnfold-baseline-web-outside-failure');
});

test('ExitPlanMode permissions offer allow everything', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/tools2');

    await expect(page.getByTestId('tool-views-demo')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('dev-tool-filter-permissions').click();
    const plan = page.getByTestId('tool-call-plan-perm');
    await expect(plan).toBeVisible();
    await expect(page.getByTestId('permission-approve-plan-perm')).toBeVisible();
    await expect(page.getByTestId('permission-approve-all-edits-plan-perm')).toBeVisible();
    await expect(page.getByTestId('permission-approve-everything-plan-perm')).toBeVisible();
    await expect(page.getByTestId('exit-plan-view')).toBeVisible();
    await expect(page.getByTestId('exit-plan-view')).toContainText('Update the schema');
    await plan.scrollIntoViewIfNeeded();
    await screenshot(page, 'exit-plan-permissions');
});

test('CodexPatch list-form changes render per-file diffs', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=codex-patch-list');
    await expect(page.getByTestId('apply-patch-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('apply-patch-file-0')).toContainText('a.ts');
    await expect(page.getByTestId('apply-patch-diff-0')).toContainText('new');
    await expect(page.getByTestId('apply-patch-file-1')).toContainText('b.ts');
    await expect(page.getByTestId('tool-full-outcome-output')).toContainText('Done');
    await screenshot(page, 'tool-detail-web-codex-patch-list');
});

test('a failed diff detail shows its error below the diff', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=edit-error');
    await expect(page.getByTestId('diff-detail')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('tool-full-outcome-error')).toContainText('String not found in file');
    await screenshot(page, 'tool-detail-web-edit-error');
});

test('CodexBash details show the command with stdout and stderr', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=codex-bash');
    await expect(page.getByTestId('bash-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('tool-header-title')).toHaveText('make');
    const bash = page.getByTestId('bash-full');
    await expect(bash).toContainText('make');
    await expect(bash).toContainText('built');
    await expect(bash).toContainText('warning: x');
    await screenshot(page, 'tool-detail-web-codex-bash');
});

test('TodoWrite and ExitPlanMode details render checklists and plans', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=todo');
    await expect(page.getByTestId('todo-view')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('todo-item-0')).toContainText('☑ Write tests');
    await expect(page.getByTestId('todo-item-1')).toContainText('☐ Fix cache');
    await expect(page.getByTestId('todo-item-2')).toContainText('☐ Ship it');
    await screenshot(page, 'tool-detail-web-todo');

    await page.goto('/dev/tool-detail?kind=plan');
    await expect(page.getByTestId('exit-plan-view')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('exit-plan-view')).toContainText('Migration plan');
    await expect(page.getByTestId('exit-plan-view')).toContainText('Update the schema');
    await screenshot(page, 'tool-detail-web-plan');
});

test('legacy Happy Harness snake-case tools open structured detail views', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/tool-detail?kind=read-file');
    await expect(page.getByTestId('read-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('read-tool-file')).toContainText('Cache.swift');
    await expect(page.getByTestId('read-tool-lines')).toHaveText('12–13 / 50');
    await expect(page.getByTestId('read-tool-content')).toContainText('let cache = Cache()');
    await expect(page.getByTestId('read-tool-truncated')).toBeVisible();
    await screenshot(page, 'tool-detail-web-legacy-read');

    await page.goto('/dev/tool-detail?kind=edit-file');
    await expect(page.getByTestId('diff-detail')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('diff-detail')).toContainText('return cached');
    await screenshot(page, 'tool-detail-web-legacy-edit');

    await page.goto('/dev/tool-detail?kind=write-file');
    await expect(page.getByTestId('diff-detail')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('diff-detail')).toContainText('let cache = Cache()');
    await screenshot(page, 'tool-detail-web-legacy-write');

    await page.goto('/dev/tool-detail?kind=apply-patch');
    await expect(page.getByTestId('apply-patch-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('apply-patch-file-0')).toBeVisible();
    await expect(page.getByTestId('apply-patch-file-0')).toContainText('src/a.ts');
    await expect(page.getByTestId('apply-patch-diff-0')).toContainText('new');
    await expect(page.getByTestId('apply-patch-file-1')).toContainText('src/b.ts');
    const addedRow = page.getByTestId('apply-patch-diff-1').getByTestId('diffview-row-0-0');
    await expect(addedRow).toContainText('one');
    await expect(addedRow).not.toContainText('+');
    await screenshot(page, 'tool-detail-web-apply-patch');

    await page.goto('/dev/tool-detail?kind=view-image');
    await expect(page.getByTestId('view-image-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('view-image-file')).toContainText('pixel.png');
    await expect(page.getByTestId('view-image-type')).toHaveText('image/png');
    await expect(page.getByTestId('view-image-size')).toContainText('448');
    await expect(page.getByTestId('view-image-preview')).toBeVisible();
    await screenshot(page, 'tool-detail-web-view-image');

    await page.goto('/dev/tool-detail?kind=list-files');
    await expect(page.getByTestId('search-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('search-tool-facts')).toContainText('/demo');
    await expect(page.getByTestId('search-tool-facts')).toContainText('2');
    await expect(page.getByTestId('search-tool-found')).toContainText('src/a.ts');
    await expect(page.getByTestId('search-tool-truncated')).toBeVisible();
    await screenshot(page, 'tool-detail-web-legacy-list');

    await page.goto('/dev/tool-detail?kind=search-files');
    await expect(page.getByTestId('search-tool-full')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('search-tool-pattern')).toContainText('TODO');
    await expect(page.getByTestId('search-tool-facts')).toContainText('/demo');
    await expect(page.getByTestId('search-tool-facts')).toContainText('1');
    await expect(page.getByTestId('search-tool-found')).toContainText('TODO first');
    await screenshot(page, 'tool-detail-web-legacy-search');
});

test('streamed chunks update one bubble and reset replaces tentative text', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await seedIsolatedAuth(context);

    await page.goto('/dev/streaming-fixture');
    await expect(page.getByText('Streaming text into one bubble.', { exact: true }))
        .toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Streaming ', { exact: true })).toHaveCount(0);
    await screenshot(page, 'streaming-fixture-web');

    await page.goto('/dev/streaming-fixture?mode=reset');
    await expect(page.getByText('Fixed answer.', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Broken', { exact: true })).toHaveCount(0);
    await screenshot(page, 'streaming-fixture-web-reset');
});

test('the in-app test page keeps its layout', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/dev/tests');

    await expect(page.getByTestId('dev-tests-screen')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Run All Tests')).toBeVisible();
    await expect(page.getByText('Test Suites', { exact: true })).toBeVisible();

    await screenshot(page, 'dev-tests');
});

test('the usage page follows the new activity and account layout', async ({ context, page }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await seedIsolatedAuth(context);
    await page.goto('/dev/usage');

    await expect(page.getByTestId('usage-screen')).toBeVisible({ timeout: 60_000 });
    const activityCard = page.getByTestId('usage-activity-card');
    await expect(activityCard).toBeVisible();
    const activityBox = await activityCard.boundingBox();
    expect(activityBox).not.toBeNull();
    expect(Math.round(activityBox!.width)).toBeLessThanOrEqual(880);
    expect(Math.round(activityBox!.width)).toBeGreaterThan(500);
    const activityStyle = await activityCard.evaluate((element) => {
        const style = getComputedStyle(element);
        return { borderRadius: style.borderRadius };
    });
    expect(activityStyle.borderRadius).toBe('26px');

    // The grid opens on today; tapping a day shows the date and its token count.
    const today = page.getByTestId('usage-activity-cell-2026-12-22');
    await expect(today).toBeVisible({ timeout: 30_000 });
    await today.click();
    const callout = page.getByTestId('usage-activity-callout');
    await expect(callout).toBeVisible();
    await expect(callout).toContainText('2026');
    await expect(callout).toContainText('tokens');

    // Activity leads, then Codex, Claude and Antigravity; each account has its plan and windows.
    const codex = page.getByTestId('usage-account-codex-work');
    const claude = page.getByTestId('usage-account-claude-anthropic');
    const antigravity = page.getByTestId('usage-account-agy-personal');
    await expect(codex).toBeVisible();
    await expect(claude).toBeVisible();
    await expect(antigravity).toBeVisible();
    await expect(codex).toContainText('Codex Work');
    await expect(codex).toContainText('Pro Max');
    await expect(codex).toContainText('Week');
    await expect(codex).toContainText('60% left');
    await expect(codex).toContainText('resets');
    await expect(claude).toContainText('Claude Work');
    await expect(claude).toContainText('Max');
    await expect(claude).toContainText('Fable');
    await expect(claude).toContainText('72% left');
    await expect(antigravity).toContainText('Antigravity Personal');
    await expect(antigravity).toContainText('88% left');
    await expect(page.getByTestId('usage-strip-codex-work')).toBeVisible();

    const activitySectionBox = await page.getByTestId('usage-activity-section').boundingBox();
    const codexSectionBox = await page.getByTestId('usage-vendor-codex').boundingBox();
    const claudeSectionBox = await page.getByTestId('usage-vendor-claude').boundingBox();
    const agySectionBox = await page.getByTestId('usage-vendor-agy').boundingBox();
    expect(activitySectionBox).not.toBeNull();
    expect(codexSectionBox).not.toBeNull();
    expect(claudeSectionBox).not.toBeNull();
    expect(agySectionBox).not.toBeNull();
    expect(activitySectionBox!.y).toBeLessThan(codexSectionBox!.y);
    expect(codexSectionBox!.y).toBeLessThan(claudeSectionBox!.y);
    expect(claudeSectionBox!.y).toBeLessThan(agySectionBox!.y);

    const accountName = page.getByText('Codex Work', { exact: true });
    const accountNameStyle = await accountName.evaluate((element) => {
        const style = getComputedStyle(element);
        return { fontSize: style.fontSize, fontFamily: style.fontFamily };
    });
    expect(accountNameStyle.fontSize).toBe('15px');
    expect(accountNameStyle.fontFamily).toContain('Figtree-SemiBold');

    await screenshot(page, 'usage-page');
});

test('the settings usage route settles into its empty state', async ({ context, page }) => {
    await seedIsolatedAuth(context);
    await page.goto('/settings/usage');
    await expect(page.getByTestId('usage-screen')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('usage-empty')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('No usage yet', { exact: true })).toBeVisible();
    await screenshot(page, 'usage-settings-empty');
});
