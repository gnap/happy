import fs from 'node:fs';
import path from 'node:path';
import nacl from 'tweetnacl';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { devLoopAccount, seedIsolatedAuth } from './auth';

/**
 * The repeatable performance lane.
 *
 * It drives the real App against the isolated server with the 2,000-message fixture, records the
 * App's own cache/fetch timings from its log lines, samples frame intervals while the transcript
 * is scrolled, and writes one JSON + Markdown report under `.dev-loop/artifacts/`.
 *
 * What this lane is for:
 *  - a hard ceiling that turns a catastrophic regression into a red test;
 *  - a same-machine baseline (`perf-baseline.json`) for tighter regression checks;
 *  - a report with the sub-timings, so a number that moved can be traced to the phase that moved.
 *
 * What it is not: an iOS frame-time measurement. RN Web is a different renderer, and the dev
 * bundle is unminified. The shared work (cache, reducer, list windowing) is what this lane can
 * compare; native frame pacing needs its own lane.
 *
 * Run through the loop so the account, server and large fixture exist:
 *
 *   node scripts/dev-loop.mjs --perf
 *
 * Or against a kept loop:
 *
 *   HAPPY_DEV_LOOP_LARGE=1 node scripts/dev-loop.mjs --keep
 *   cd packages/happy-app && HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
 *     HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts yarn test:e2e:perf
 */

test.describe.configure({ mode: 'serial' });

const LARGE_TAG = 'happy-dev-large';
const STREAM_TAG = 'happy-dev-stream';
const SERVER_URL = process.env.HAPPY_DEV_LOOP_SERVER_URL ?? 'http://127.0.0.1:3305';
const REPORT_DIR = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
const BASELINE_PATH = path.join(__dirname, 'perf-baseline.json');

/** Hard ceilings: loose enough for a dev bundle on a busy laptop, tight enough to catch a cliff. */
const BUDGET = {
    coldOpenMs: 5_000,
    warmOpenMs: 3_000,
    frameP95Ms: 50,
    droppedFrameRatio: 0.25,
    cacheHydrateMs: 500,
};

interface FrameStats {
    count: number;
    p50: number;
    p95: number;
    max: number;
    dropped: number;
    droppedRatio: number;
}

interface Report {
    generatedAt: string;
    fixture: string;
    metrics: {
        coldOpenMs: number;
        warmOpenMs: number;
        frame: FrameStats;
        cacheHydrateMs: number | null;
        cacheHydrateVia: 'hot-window' | 'sqlite' | null;
        fetchSessions: { totalMs: number; networkMs: number; parseMs: number; decryptMs: number; keyDecryptMs: number; metadataDecryptMs: number; yieldMs: number; applyMs: number } | null;
        fetchMessages: { totalMs: number; hydrateMs: number; messages: number } | null;
        scrollRoundsAdvanced: number;
        olderPagesLoaded: number | null;
        deepestIndex: number | null;
        heapBeforeMb: number | null;
        heapAfterMb: number | null;
    };
    console: {
        hotWindows: Array<{ messages: number; ms: number; bytes: number }>;
        cacheLoads: Array<{ kind: string; rowMs: number; messagesMs: number; reducerStateMs: number; messages: number; stateBytes: number }>;
        cacheSaves: Array<{ messages: number; totalMs: number; reducerStateMs: number }>;
        fetchSessions: Array<{ totalMs: number; networkMs: number; parseMs: number; decryptMs: number; keyDecryptMs: number; metadataDecryptMs: number; yieldMs: number; applyMs: number; sessions: number }>;
        fetchMessages: Array<{ totalMs: number; hydrateMs: number; messages: number }>;
        cacheLifecycle: string[];
    };
}

async function installProbes(context: BrowserContext): Promise<void> {
    await context.addInitScript(() => {
        (window as any).__perfProbe = { frames: [] as number[], recording: false };
    });
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index];
}

function frameStats(frames: number[]): FrameStats {
    // The first interval spans the probe setup, not a rendered frame.
    const samples = frames.slice(1).filter((value) => Number.isFinite(value) && value > 0);
    const sorted = [...samples].sort((a, b) => a - b);
    const dropped = samples.filter((value) => value > 1000 / 60 * 2).length;
    return {
        count: samples.length,
        p50: Math.round(percentile(sorted, 50) * 10) / 10,
        p95: Math.round(percentile(sorted, 95) * 10) / 10,
        max: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
        dropped,
        droppedRatio: samples.length === 0 ? 0 : Math.round((dropped / samples.length) * 1000) / 1000,
    };
}

/**
 * Append live session messages over the server API while a test scrolls.
 *
 * This is the same wire shape `scripts/dev-loop.mjs` seeds, posted one message at a time after the
 * App is already connected, so the sync socket delivers each row as a live update rather than a
 * page of history.
 */
async function postStreamMessages(
    token: string,
    secretBase64: string,
    sessionId: string,
    count: number,
    intervalMs: number,
): Promise<{ sent: number; lastText: string }> {
    const secret = Buffer.from(secretBase64, 'base64url');
    const runId = Date.now().toString(36);
    let sent = 0;
    let lastText = '';
    for (let index = 0; index < count; index += 1) {
        const localId = `stream-${runId}-${String(index).padStart(3, '0')}`;
        const text = `${STREAM_TAG} live ${runId}-${String(index).padStart(4, '0')}`;
        const envelope = {
            role: 'session',
            content: {
                id: localId,
                time: Date.now(),
                role: 'agent',
                ev: { t: 'text', text },
            },
            meta: { sentFrom: 'cli' },
        };
        const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(envelope)), nonce, secret);
        const content = Buffer.concat([Buffer.from(nonce), Buffer.from(ciphertext)]).toString('base64');
        const response = await fetch(`${SERVER_URL}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ messages: [{ content, localId }] }),
        });
        if (!response.ok) {
            throw new Error(`stream message ${index} failed: ${response.status} ${await response.text()}`);
        }
        sent += 1;
        lastText = text;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return { sent, lastText };
}

async function startFrameProbe(page: Page): Promise<void> {
    await page.evaluate(() => {
        const probe = (window as any).__perfProbe;
        probe.frames = [];
        probe.recording = true;
        let last = performance.now();
        const tick = (now: number) => {
            if (!probe.recording) return;
            probe.frames.push(now - last);
            last = now;
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
}

async function stopFrameProbe(page: Page): Promise<{ frames: number[] }> {
    return page.evaluate(() => {
        const probe = (window as any).__perfProbe;
        probe.recording = false;
        return { frames: probe.frames.slice() };
    });
}

function hotWindows(lines: string[]): Report['console']['hotWindows'] {
    const pattern = /messageCache: hot (?:window|messages) (\d+) messages for \S+ in (\d+)ms \((\d+)b/;
    return lines.flatMap((line) => {
        const match = pattern.exec(line);
        if (!match) return [];
        return [{ messages: Number(match[1]), ms: Number(match[2]), bytes: Number(match[3]) }];
    });
}

function cacheLoads(lines: string[]): Report['console']['cacheLoads'] {
    const pattern = /messageCache: kind=(\w+) session=\S+ row=(\d+)ms messages=(\d+)ms\((\d+)\) reducerState=(\d+)ms\((\d+)b\)/;
    return lines.flatMap((line) => {
        const match = pattern.exec(line);
        if (!match) return [];
        return [{
            kind: match[1],
            rowMs: Number(match[2]),
            messagesMs: Number(match[3]),
            messages: Number(match[4]),
            reducerStateMs: Number(match[5]),
            stateBytes: Number(match[6]),
        }];
    });
}

function cacheSaves(lines: string[]): Report['console']['cacheSaves'] {
    const pattern = /messageCache: saved (\d+) messages for \S+ .*? in (\d+)ms \(reducer state (\d+)ms\)/;
    return lines.flatMap((line) => {
        const match = pattern.exec(line);
        if (!match) return [];
        return [{ messages: Number(match[1]), totalMs: Number(match[2]), reducerStateMs: Number(match[3]) }];
    });
}

function fetchSessions(lines: string[]): Report['console']['fetchSessions'] {
    const pattern = /fetchSessions: (\d+)ms total \| network (\d+)ms \| parse (\d+)ms .*?\| decrypt (\d+)ms \(keys (\d+)ms \+ meta (\d+)ms, yield (\d+)ms\) \| apply (\d+)ms \| (\d+) sessions/;
    return lines.flatMap((line) => {
        const match = pattern.exec(line);
        if (!match) return [];
        return [{
            totalMs: Number(match[1]),
            networkMs: Number(match[2]),
            parseMs: Number(match[3]),
            decryptMs: Number(match[4]),
            keyDecryptMs: Number(match[5]),
            metadataDecryptMs: Number(match[6]),
            yieldMs: Number(match[7]),
            applyMs: Number(match[8]),
            sessions: Number(match[9]),
        }];
    });
}

function fetchMessages(lines: string[]): Report['console']['fetchMessages'] {
    const pattern = /fetchMessages completed for \S+: (\d+) messages, .*? in (\d+)ms \(hydrate (\d+)ms\)/;
    return lines.flatMap((line) => {
        const match = pattern.exec(line);
        if (!match) return [];
        return [{ messages: Number(match[1]), totalMs: Number(match[2]), hydrateMs: Number(match[3]) }];
    });
}

async function deepestMessageIndex(page: Page): Promise<number | null> {
    const texts = await page.locator(`text=/${LARGE_TAG} message [0-9]{4}/`).allTextContents();
    const indices = texts
        .map((text) => Number(text.match(/([0-9]{4})/)?.[1]))
        .filter((value) => !Number.isNaN(value));
    return indices.length > 0 ? Math.min(...indices) : null;
}

function largeRow(page: Page) {
    return page
        .getByTestId('sessions-list')
        .locator('[data-testid^="session-row-"]')
        .filter({ hasText: LARGE_TAG })
        .first();
}

async function openLarge(page: Page): Promise<number> {
    const row = largeRow(page);
    await expect(row).toBeVisible({ timeout: 60_000 });
    const started = await page.evaluate(() => performance.now());
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(new RegExp(`${LARGE_TAG} message [0-9]{4}`)).first()).toBeVisible({ timeout: 60_000 });
    const ended = await page.evaluate(() => performance.now());
    return Math.round(ended - started);
}

async function heapMb(page: Page): Promise<number | null> {
    const session = await page.context().newCDPSession(page);
    await session.send('Performance.enable');
    const response = await session.send('Performance.getMetrics');
    const metric = response.metrics.find((entry) => entry.name === 'JSHeapUsedSize');
    await session.detach();
    return metric ? Math.round((metric.value / 1024 / 1024) * 10) / 10 : null;
}

/**
 * Scroll to the older edge and wait for the page it asks for.
 *
 * Returning as soon as `scrollTop` moved would measure an idle list: the frame probe's 16.7ms
 * intervals would be the only thing recorded, and the work that actually matters — the older-page
 * read, normalization and prepend — would happen after the probe stopped. Waiting for the visible
 * oldest message to move makes the prepend part of the measured window.
 */
async function scrollAndPage(page: Page, rounds: number): Promise<{ roundsAdvanced: number; deepestIndex: number | null }> {
    let deepest = await deepestMessageIndex(page);
    let roundsAdvanced = 0;
    const scrollToOlderEdge = () => page.evaluate(() => {
        const list = document.querySelector('[data-testid="chat-list"]') as HTMLElement | null;
        if (!list) throw new Error('chat-list not found');
        // The transcript is inverted: the end of scrollTop is the older edge.
        list.scrollTop = list.scrollHeight;
    });
    for (let round = 0; round < rounds; round += 1) {
        const before = deepest;
        // Two scrolls with a layout turn between, as the large-session regression test does: the
        // first reaches the current end and asks for a page; the second reaches the end the
        // newly prepended page created. One scroll per round stalls after the first page.
        await scrollToOlderEdge();
        await page.waitForTimeout(180);
        await scrollToOlderEdge();
        // Give the read a chance to land; poll for the older window instead of assuming a delay.
        for (let wait = 0; wait < 12; wait += 1) {
            await page.waitForTimeout(100);
            const current = await deepestMessageIndex(page);
            if (current !== null && (deepest === null || current < deepest)) {
                deepest = current;
                break;
            }
        }
        if (before !== null && deepest !== null && deepest < before) {
            roundsAdvanced += 1;
        }
    }
    return { roundsAdvanced, deepestIndex: deepest };
}

function writeReport(report: Report): void {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(path.join(REPORT_DIR, 'perf-latest.json'), JSON.stringify(report, null, 2) + '\n');
    const { metrics } = report;
    const summary = [
        `# Performance lane ${report.generatedAt}`,
        '',
        `Fixture: ${report.fixture}`,
        '',
        '| Metric | Value | Budget |',
        '| --- | ---: | ---: |',
        `| Cold open | ${metrics.coldOpenMs} ms | ${BUDGET.coldOpenMs} ms |`,
        `| Warm open (cache) | ${metrics.warmOpenMs} ms | ${BUDGET.warmOpenMs} ms |`,
        `| Frame p50 / p95 | ${metrics.frame.p50} / ${metrics.frame.p95} ms | p95 ${BUDGET.frameP95Ms} ms |`,
        `| Dropped frames | ${(metrics.frame.droppedRatio * 100).toFixed(1)}% (${metrics.frame.dropped}/${metrics.frame.count}) | ${(BUDGET.droppedFrameRatio * 100).toFixed(1)}% |`,
        `| Cache hydrate (${metrics.cacheHydrateVia ?? '—'}) | ${metrics.cacheHydrateMs ?? '—'} ms | ${BUDGET.cacheHydrateMs} ms |`,
        `| Message read | ${metrics.fetchMessages ? `${metrics.fetchMessages.totalMs} ms (hydrate ${metrics.fetchMessages.hydrateMs} ms, ${metrics.fetchMessages.messages} msgs)` : '—'} | — |`,
        `| Older pages | ~${metrics.olderPagesLoaded ?? '—'} (${metrics.scrollRoundsAdvanced}/${30} rounds advanced, oldest ${metrics.deepestIndex ?? '—'}) | — |`,
        `| fetchSessions | ${metrics.fetchSessions ? `${metrics.fetchSessions.totalMs} ms (keys ${metrics.fetchSessions.keyDecryptMs} + meta ${metrics.fetchSessions.metadataDecryptMs}, yield ${metrics.fetchSessions.yieldMs}, apply ${metrics.fetchSessions.applyMs})` : '—'} | — |`,
        `| JS heap before / after | ${metrics.heapBeforeMb ?? '—'} / ${metrics.heapAfterMb ?? '—'} MB | — |`,
        '',
        'Hot windows:',
        '```json',
        JSON.stringify(report.console.hotWindows, null, 2),
        '```',
        '',
        'Cache loads:',
        '```json',
        JSON.stringify(report.console.cacheLoads, null, 2),
        '```',
        '',
        'Message reads:',
        '```json',
        JSON.stringify(report.console.fetchMessages, null, 2),
        '```',
        '',
        'fetchSessions:',
        '```json',
        JSON.stringify(report.console.fetchSessions, null, 2),
        '```',
        '',
        'Session-list cache lifecycle:',
        '```',
        ...report.console.cacheLifecycle,
        '```',
        '',
    ].join('\n');
    fs.writeFileSync(path.join(REPORT_DIR, 'perf-latest.md'), summary + '\n');
    console.log(summary);
    if (process.env.HAPPY_PERF_UPDATE_BASELINE === '1') {
        fs.writeFileSync(BASELINE_PATH, JSON.stringify(metrics, null, 2) + '\n');
        console.log(`[perf] wrote baseline ${BASELINE_PATH}`);
    }
}

test('the large session opens and scrolls within the performance budget', async ({ context, page }) => {
    test.skip(process.env.HAPPY_DEV_LOOP_LARGE !== '1', 'run with HAPPY_DEV_LOOP_LARGE=1 (or scripts/dev-loop.mjs --perf)');

    const consoleLines: string[] = [];
    page.on('console', (message) => consoleLines.push(message.text()));

    await seedIsolatedAuth(context);
    await installProbes(context);

    await page.goto('/');
    // The large home fixture can leave the list's scroll at its own position; the large row is
    // among the newest sessions at the top.
    const homeList = page.getByTestId('sessions-list');
    await expect(homeList).toBeVisible({ timeout: 60_000 });
    const homeBox = await homeList.boundingBox();
    if (homeBox) {
        await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2);
        await page.mouse.wheel(0, -20_000);
        await page.waitForTimeout(500);
    }
    await homeList.evaluate((element) => {
        element.scrollTop = 0;
    });
    await page.waitForTimeout(300);
    await expect(largeRow(page)).toBeVisible({ timeout: 60_000 });
    const heapBeforeMb = await heapMb(page);

    // Cold: the App has not read this session in this browser context.
    const coldOpenMs = await openLarge(page);
    await page.screenshot({ path: path.join(REPORT_DIR, 'perf-large-open.png'), fullPage: false });

    // Scroll the cold page: it has a live older cursor. (The warm page below reads a hot window,
    // and the exercise here is the paging path, not that window's bookmark.)
    await startFrameProbe(page);
    const paging = await scrollAndPage(page, 30);
    const { frames } = await stopFrameProbe(page);

    // Warm: reload the App, then open the same session; this is the tap's first-frame path, which
    // reads the hot window synchronously. The SQLite path answers only when it misses.
    await page.reload();
    await expect(homeList).toBeVisible({ timeout: 60_000 });
    const warmBox = await homeList.boundingBox();
    if (warmBox) {
        await page.mouse.move(warmBox.x + warmBox.width / 2, warmBox.y + warmBox.height / 2);
        await page.mouse.wheel(0, -20_000);
        await page.waitForTimeout(500);
    }
    await homeList.evaluate((element) => {
        element.scrollTop = 0;
    });
    await page.waitForTimeout(300);
    await expect(largeRow(page)).toBeVisible({ timeout: 60_000 });
    const warmOpenMs = await openLarge(page);
    const heapAfterMb = await heapMb(page);

    const loads = cacheLoads(consoleLines);
    const fetches = fetchSessions(consoleLines);
    const saves = cacheSaves(consoleLines);
    const hot = hotWindows(consoleLines);
    const reads = fetchMessages(consoleLines);
    const warmLoad = loads[loads.length - 1];
    const warmHot = hot[hot.length - 1];
    const report: Report = {
        generatedAt: new Date().toISOString(),
        fixture: LARGE_TAG,
        metrics: {
            coldOpenMs,
            warmOpenMs,
            frame: frameStats(frames),
            cacheHydrateMs: warmHot?.ms ?? (warmLoad ? warmLoad.rowMs + warmLoad.messagesMs + warmLoad.reducerStateMs : null),
            cacheHydrateVia: warmHot ? 'hot-window' : warmLoad ? 'sqlite' : null,
            fetchSessions: fetches[0] ?? null,
            fetchMessages: reads[reads.length - 1] ?? null,
            scrollRoundsAdvanced: paging.roundsAdvanced,
            olderPagesLoaded: paging.deepestIndex === null ? null : Math.floor((2_000 - paging.deepestIndex) / 100),
            deepestIndex: paging.deepestIndex,
            heapBeforeMb,
            heapAfterMb,
        },
        console: {
            hotWindows: hot,
            cacheLoads: loads,
            cacheSaves: saves,
            fetchSessions: fetches,
            fetchMessages: reads,
            cacheLifecycle: consoleLines.filter((line) => line.includes('sessionsListCache')),
        },
    };
    writeReport(report);

    // Hard ceilings. These are a regression alarm, not a target: the baseline file is what makes
    // a same-machine comparison precise.
    expect(coldOpenMs).toBeLessThan(BUDGET.coldOpenMs);
    expect(warmOpenMs).toBeLessThan(BUDGET.warmOpenMs);
    expect(report.metrics.frame.p95).toBeLessThan(BUDGET.frameP95Ms);
    expect(report.metrics.frame.droppedRatio).toBeLessThan(BUDGET.droppedFrameRatio);
    if (report.metrics.cacheHydrateMs !== null) {
        expect(report.metrics.cacheHydrateMs).toBeLessThan(BUDGET.cacheHydrateMs);
    }
    // The frame numbers only mean something if the scroll actually asked for older pages.
    expect(paging.roundsAdvanced).toBeGreaterThanOrEqual(3);
    expect(paging.deepestIndex).not.toBeNull();
    expect(paging.deepestIndex!).toBeLessThan(1_900);

    if (fs.existsSync(BASELINE_PATH) && process.env.HAPPY_PERF_BASELINE !== 'off') {
        const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as Report['metrics'];
        const tolerance = 1.5;
        const slackMs = 30;
        const compare = (name: keyof typeof baseline, value: number) => {
            const previous = baseline[name];
            if (typeof previous !== 'number') return;
            expect(value, `${name} regressed against ${BASELINE_PATH}`).toBeLessThan(previous * tolerance + slackMs);
        };
        compare('coldOpenMs', coldOpenMs);
        compare('warmOpenMs', warmOpenMs);
        if (report.metrics.cacheHydrateMs !== null) compare('cacheHydrateMs', report.metrics.cacheHydrateMs);
        const previousFrame = baseline.frame;
        if (previousFrame) {
            expect(report.metrics.frame.p95).toBeLessThan(previousFrame.p95 * tolerance + slackMs);
            expect(report.metrics.frame.droppedRatio).toBeLessThan(Math.max(0.05, previousFrame.droppedRatio * tolerance));
        }
    }
});

/**
 * The home-list half of the lane: 240 project-grouped sessions, a quarter of them archived,
 * scrolled from the newest rows to the archive divider. It measures the list's own render and
 * scroll cost, which the message lane never touches because it opens one conversation.
 */
test('the large home list opens and scrolls within the performance budget', async ({ context, page }) => {
    test.skip(process.env.HAPPY_DEV_LOOP_HOME_LARGE !== '1', 'run with HAPPY_DEV_LOOP_HOME_LARGE=1 and seed the home fixtures');

    await seedIsolatedAuth(context);
    await installProbes(context);

    const coldStartedAt = Date.now();
    await page.goto('/');
    const list = page.getByTestId('sessions-list');
    await expect(list).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid^="session-row-"]').first()).toBeVisible({ timeout: 60_000 });
    const coldBootMs = Date.now() - coldStartedAt;

    // The first navigation pays the dev server's bundle/data boot. Reload after it so the number
    // describes the home list itself, with the hot caches a second entry has.
    const warmStartedAt = Date.now();
    await page.reload();
    await expect(list).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid^="session-row-"]').first()).toBeVisible({ timeout: 60_000 });
    const homeRenderMs = Date.now() - warmStartedAt;

    const listBox = await list.boundingBox();
    expect(listBox).not.toBeNull();
    await page.mouse.move(listBox!.x + listBox!.width / 2, listBox!.y + listBox!.height / 2);

    await startFrameProbe(page);
    let reachedHome = false;
    for (let round = 0; round < 40; round += 1) {
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(300);
        if (!reachedHome && await page.getByTestId('project-group-~/happy-home/project-04').count() > 0) {
            reachedHome = true;
        }
    }
    const { frames } = await stopFrameProbe(page);

    // The archive divider is after the live rows; reveal it and check an archived fixture.
    const toggle = page.getByTestId('archive-toggle');
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    await toggle.scrollIntoViewIfNeeded();
    await toggle.click();
    await page.waitForTimeout(500);
    let archivedRevealed = false;
    // The oldest fixture is the last archived row. It is beyond the server's first 200-row page,
    // so reaching it also proves the App followed the session-list cursor instead of showing a
    // silently truncated account.
    let oldestHomeReached = false;
    for (let round = 0; round < 20; round += 1) {
        if (await page.getByText('session-120', { exact: true }).count() > 0) {
            archivedRevealed = true;
        }
        if (await page.getByText('session-0', { exact: true }).count() > 0) {
            oldestHomeReached = true;
        }
        if (archivedRevealed && oldestHomeReached) break;
        await list.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
        });
        await page.waitForTimeout(150);
    }

    const report = {
        generatedAt: new Date().toISOString(),
        fixture: 'happy-home-*',
        metrics: {
            coldBootMs,
            homeRenderMs,
            frame: frameStats(frames),
            reachedHome,
            archivedRevealed,
            oldestHomeReached,
        },
    };
    fs.writeFileSync(path.join(REPORT_DIR, 'perf-home-latest.json'), JSON.stringify(report, null, 2) + '\n');
    const summary = [
        '# Home-list performance',
        '',
        `- cold boot: ${coldBootMs} ms`,
        `- home render (warm reload): ${homeRenderMs} ms`,
        `- frame p50/p95: ${report.metrics.frame.p50}/${report.metrics.frame.p95} ms`,
        `- dropped: ${report.metrics.frame.dropped}/${report.metrics.frame.count}`,
        `- reached live home rows: ${reachedHome}`,
        `- revealed archived home rows: ${archivedRevealed}`,
        `- reached the oldest fixture (past the first 200-row page): ${oldestHomeReached}`,
        '',
    ].join('\n');
    fs.writeFileSync(path.join(REPORT_DIR, 'perf-home-latest.md'), summary + '\n');
    console.log(summary);

    expect(homeRenderMs).toBeLessThan(BUDGET.warmOpenMs);
    expect(report.metrics.frame.p95).toBeLessThan(BUDGET.frameP95Ms);
    expect(report.metrics.frame.droppedRatio).toBeLessThan(BUDGET.droppedFrameRatio);
    expect(reachedHome).toBe(true);
    expect(archivedRevealed).toBe(true);
    expect(oldestHomeReached).toBe(true);
});

/**
 * The interaction the native performance assessment calls the ceiling: a turn is streaming while
 * the reader is scrolling through history. The App must apply live rows without yanking the
 * viewport away from the reader, and the list must keep its frame pacing under both loads.
 */
test('scrolling through history stays smooth while a turn streams', async ({ context, page }) => {
    test.skip(process.env.HAPPY_DEV_LOOP_STREAM !== '1', 'run with HAPPY_DEV_LOOP_STREAM=1');

    const account = devLoopAccount();
    await seedIsolatedAuth(context);
    await installProbes(context);
    await page.goto('/');

    const row = page
        .getByTestId('sessions-list')
        .locator('[data-testid^="session-row-"]')
        .filter({ hasText: STREAM_TAG })
        .first();
    await expect(row).toBeVisible({ timeout: 60_000 });
    const testId = await row.getAttribute('data-testid');
    if (!testId) throw new Error('the streaming fixture row has no session id');
    const sessionId = testId.slice('session-row-'.length);

    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('chat-list')).toBeVisible({ timeout: 60_000 });
    // Earlier streaming runs append live rows, so the newest page is not necessarily a seeded
    // message; any row proves the transcript is mounted before the probe starts.
    await expect(page.getByText(new RegExp(STREAM_TAG)).first()).toBeVisible({ timeout: 60_000 });

    const list = page.getByTestId('chat-list');
    // Leave the newest edge first: a reader who is scrolling history must not be pulled back down
    // by the first streamed message.
    await list.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
    });
    await page.waitForTimeout(300);

    await startFrameProbe(page);
    const stream = postStreamMessages(account.token, account.secret, sessionId, 80, 40);
    for (let round = 0; round < 25; round += 1) {
        await list.evaluate((element, odd) => {
            const max = element.scrollHeight - element.clientHeight;
            element.scrollTop = odd ? max : Math.max(0, max - 600);
        }, round % 2 === 1);
        await page.waitForTimeout(120);
    }
    const { sent, lastText } = await stream;
    const { frames } = await stopFrameProbe(page);

    // Returning to the newest message proves the live rows were applied, not just dropped on the
    // floor while the reader was away from the bottom. Consecutive agent text is drawn as one
    // contiguous block, so the last live row is a substring of the block.
    await list.evaluate((element) => {
        element.scrollTop = 0;
    });
    await expect(page.getByText(new RegExp(lastText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeVisible({ timeout: 30_000 });

    const stats = frameStats(frames);
    const report = {
        generatedAt: new Date().toISOString(),
        fixture: STREAM_TAG,
        metrics: {
            frame: stats,
            sent,
            scrollRounds: 25,
        },
    };
    fs.writeFileSync(path.join(REPORT_DIR, 'perf-stream-latest.json'), JSON.stringify(report, null, 2) + '\n');
    const summary = [
        '# Streaming-while-scrolling',
        '',
        `- live messages sent: ${sent}`,
        `- frame p50/p95: ${stats.p50}/${stats.p95} ms`,
        `- dropped: ${stats.dropped}/${stats.count} (${Math.round(stats.droppedRatio * 1000) / 10}%)`,
        `- scroll rounds: 25`,
        '',
    ].join('\n');
    fs.writeFileSync(path.join(REPORT_DIR, 'perf-stream-latest.md'), summary + '\n');
    console.log(summary);

    expect(sent).toBe(80);
    expect(stats.p95).toBeLessThan(BUDGET.frameP95Ms);
    expect(stats.droppedRatio).toBeLessThan(BUDGET.droppedFrameRatio);
});
