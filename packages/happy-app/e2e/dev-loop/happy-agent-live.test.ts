import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import nacl from 'tweetnacl';
import { devLoopAccount, seedIsolatedAuth } from './auth';

/**
 * The live Happy Agent lane: a real `happy-agent` session on the isolated daemon/server.
 *
 * Opt in with HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 after scripts/happy-agent-e2e.mjs spawns a
 * session. The default dev-loop suite must not need provider credentials or network access.
 */
const LIVE = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE === '1';
const SESSION_TEXT = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION ?? 'happy-agent-e2e';
const SESSION_ID = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION_ID;

test.describe.configure({ mode: 'serial' });

async function screenshot(page: Page, name: string): Promise<void> {
    const dir = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? 'test-results';
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

async function openLiveSession(page: Page): Promise<void> {
    await page.setViewportSize({ width: 700, height: 900 });
    await seedIsolatedAuth(page.context());
    await page.goto('/');
    const row = SESSION_ID
        ? page.getByTestId(`session-row-${SESSION_ID}`)
        : page
            .getByTestId('sessions-list')
            .locator('[data-testid^="session-row-"]')
            .filter({ hasText: SESSION_TEXT })
            .first();
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.click();
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
}

/** Assistant output only: the user's own prompt also contains the markers. */
function agentBlocks(page: Page, text: string) {
    return page.locator('[data-testid^="agent-message-block-"]').filter({ hasText: text });
}

async function send(page: Page, text: string): Promise<void> {
    const composer = page.getByPlaceholder('Type a message ...');
    await composer.fill(text);
    await composer.press('Enter');
}

/** Provider env variables the live session was started with, as App profile entries. */
function liveProfileEnv(flag: string): Array<{ name: string; value: string }> {
    const keys = [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_MODEL',
        'ANTHROPIC_DEFAULT_OPUS_MODEL',
        'ANTHROPIC_DEFAULT_SONNET_MODEL',
        'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        'ANTHROPIC_SMALL_FAST_MODEL',
        'OPENAI_API_KEY',
        'CODEX_API_KEY',
        'OPENAI_BASE_URL',
        'CODEX_BASE_URL',
        'OPENAI_API_BASE',
        'OPENAI_MODEL',
        'CODEX_MODEL',
    ];
    const entries = keys
        .filter((key) => typeof process.env[key] === 'string' && process.env[key]!.trim().length > 0)
        .map((key) => ({ name: key, value: process.env[key]! }));
    entries.push({ name: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', value: flag });
    return entries;
}

async function chooseLiveProfile(page: Page, sessionId: string, name: string): Promise<void> {
    await page.goto(`/session/${sessionId}/info`);
    const profileItem = page.getByText('Profile', { exact: true }).first();
    await expect(profileItem).toBeVisible({ timeout: 60_000 });
    await profileItem.click();
    const option = page.getByText(name, { exact: true }).last();
    await expect(option).toBeVisible({ timeout: 15_000 });
    await option.click();
    await page.goto(`/session/${sessionId}`);
    await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
}

test.describe('Happy Agent live', () => {
    test.skip(!LIVE, 'set HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE=1 with a live happy-agent session');

    test('replies, handles a tool permission, and remembers it for the session', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await send(page, 'Reply with exactly: HAPPY-AGENT-E2E-OK');
        await expect(agentBlocks(page, 'HAPPY-AGENT-E2E-OK').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-reply');

        // A bash tool asks for permission in the default mode; choosing "for this tool" puts
        // the exact command in the session allowlist.
        await send(
            page,
            'Use the Bash tool to run exactly `echo HAPPY-AGENT-ALLOWLIST-TEST` and then reply FIRST-TOOL-DONE.',
        );
        const allowForSession = page.getByText("Yes, don't ask again for this tool", { exact: true });
        await expect(allowForSession).toBeVisible({ timeout: 120_000 });
        await screenshot(page, 'happy-agent-live-permission');
        await allowForSession.click();
        await expect(agentBlocks(page, 'FIRST-TOOL-DONE').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });

        // The same exact command must now run without asking again. If it asks, the marker
        // never appears before the timeout, so this also covers the session allowlist.
        await send(
            page,
            'Use the Bash tool to run exactly `echo HAPPY-AGENT-ALLOWLIST-TEST` again, then reply SECOND-TOOL-DONE.',
        );
        await expect(agentBlocks(page, 'SECOND-TOOL-DONE').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-allowlist');
    });

    test('runs an external Claude Code subagent with prompt, model and permission card', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        // Accept Edits maps to workspace_write: create_agent still asks at the Happy harness,
        // and the child Claude Code runs in acceptEdits mode, where Bash asks its own permission
        // instead of auto mode swallowing it.
        await page.getByTestId('composer-permission').click();
        await page.getByTestId('composer-permission-menu').getByText('Accept Edits', { exact: true }).click();
        await expect(page.getByTestId('composer-permission')).toContainText('Accept Edits');

        fs.rmSync('/tmp/happy-agent-external-harness-touch', { force: true });
        const childPrompt = 'Use the Bash tool to run exactly `touch /tmp/happy-agent-external-harness-touch` and then reply exactly EXTERNAL-HARNESS-OK.';
        await send(
            page,
            `Use the create_agent tool with harness "claude-code", model "sonnet", description "External harness probe", and prompt "${childPrompt}" — pass the prompt verbatim. After the sub-agent finishes, reply exactly PARENT-EXTERNAL-DONE.`,
        );

        const createAgentCard = page.locator('[data-testid^="tool-message-"]')
            .filter({ hasText: 'External harness probe' })
            .filter({ has: page.locator('[data-testid^="permission-approve-"]') })
            .last();
        await expect(createAgentCard).toBeVisible({ timeout: 180_000 });
        await createAgentCard.locator('[data-testid^="permission-approve-"]').first().click();

        // The child's own tool call comes back as a foreign-harness permission card.
        const foreignCard = page.locator('[data-testid^="tool-message-"]')
            .filter({ hasText: /Claude Code.*permission required/i })
            .filter({ has: page.locator('[data-testid^="permission-approve-"]') })
            .last();
        await expect(foreignCard).toBeVisible({ timeout: 120_000 });
        await screenshot(page, 'happy-agent-live-foreign-permission');
        await foreignCard.locator('[data-testid^="permission-approve-"]').first().click();

        await expect(agentBlocks(page, 'PARENT-EXTERNAL-DONE').first()).toBeVisible({ timeout: 180_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        expect(fs.existsSync('/tmp/happy-agent-external-harness-touch')).toBe(true);

        // Opening the create_agent card reaches the child's own chat, whose header shows the
        // launch prompt and model and whose transcript holds the child's reply.
        const toolCard = page.locator('[data-testid^="tool-call-"]')
            .filter({ hasText: 'External harness probe' })
            .first();
        await expect(toolCard).toBeVisible({ timeout: 60_000 });
        await toolCard.click();
        await expect(page.getByTestId('subagent-chat')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId('subagent-meta-identity')).toContainText('Claude Code');
        await expect(page.getByTestId('subagent-meta-identity')).toContainText('sonnet');
        await expect(page.getByTestId('subagent-prompt')).toContainText('/tmp/happy-agent-external-harness-touch');
        const subagentChat = page.getByTestId('subagent-chat');
        await expect(subagentChat.locator('[data-testid^="agent-message-block-"]').filter({ hasText: 'EXTERNAL-HARNESS-OK' }).first()).toBeVisible({ timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-foreign-subagent');

        // A reload opens the same read-only transcript straight from the route, with its header
        // metadata and child output intact.
        await page.reload();
        await expect(page.getByTestId('subagent-chat')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId('subagent-meta-identity')).toContainText('Claude Code');
        await expect(page.getByTestId('subagent-meta-identity')).toContainText('sonnet');
        await expect(page.getByTestId('subagent-prompt')).toContainText('/tmp/happy-agent-external-harness-touch');
        await expect(page.getByTestId('subagent-chat')
            .locator('[data-testid^="agent-message-block-"]')
            .filter({ hasText: 'EXTERNAL-HARNESS-OK' })
            .first()).toBeVisible({ timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-foreign-subagent-reload');
    });

    test('runs tools without asking in Full Access mode', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await page.getByTestId('composer-permission').click();
        await page.getByTestId('composer-permission-menu').getByText('Full Access', { exact: true }).click();
        await expect(page.getByTestId('composer-permission')).toContainText('Full Access');

        // Earlier tests' approved cards stay in the transcript, so count the permission buttons:
        // a new approval prompt in this mode would add one.
        const allowButtons = page.getByText("Yes, don't ask again for this tool", { exact: true });
        const priorAllowButtons = await allowButtons.count();
        await send(page, 'Use the Bash tool to run exactly `echo HAPPY-AGENT-YOLO-OK` and then reply YOLO-DONE.');
        await expect(agentBlocks(page, 'YOLO-DONE').first()).toBeVisible({ timeout: 120_000 });
        await expect(allowButtons).toHaveCount(priorAllowButtons);
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-yolo');
    });

    test('delivers a non-image attachment to the model', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        const attachmentPath = '/tmp/happy-agent-live-attachment.txt';
        fs.writeFileSync(attachmentPath, 'HAPPY-ATTACHMENT-CONTENT-42');
        const chooserPromise = page.waitForEvent('filechooser');
        await page.getByTestId('composer-attach').click();
        await page.getByTestId('attach-files').click();
        const chooser = await chooserPromise;
        await chooser.setFiles(attachmentPath);
        await expect(page.getByText('happy-agent-live-attachment.txt')).toBeVisible({ timeout: 30_000 });

        await send(page, 'Read the attached file with the Read tool and reply with the exact token it contains.');
        await expect(agentBlocks(page, 'HAPPY-ATTACHMENT-CONTENT-42').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-attachment');
    });

    test('delivers an image attachment to the model', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        const attachmentPath = '/tmp/happy-agent-live-image.png';
        fs.writeFileSync(attachmentPath, Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            'base64',
        ));
        const chooserPromise = page.waitForEvent('filechooser');
        await page.getByTestId('composer-attach').click();
        await page.getByTestId('attach-files').click();
        const chooser = await chooserPromise;
        await chooser.setFiles(attachmentPath);
        await page.waitForTimeout(1_000);

        await send(page, 'An image is attached. Reply with exactly IMAGE-ATTACHMENT-SEEN.');
        await expect(page.getByTestId('user-attachment-image-0').last()).toBeVisible({ timeout: 60_000 });
        await expect(agentBlocks(page, 'IMAGE-ATTACHMENT-SEEN').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-image');
    });

    test('asks a question through AskUserQuestion and returns the answer', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await send(
            page,
            'Use the AskUserQuestion tool to ask exactly "Which option should I pick?" with two options: "Alpha" and "Beta". After I answer, reply exactly PICKED=<the selected label>.',
        );
        await expect(page.getByText('Which option should I pick?').first()).toBeVisible({ timeout: 120_000 });
        await page.getByText('Alpha', { exact: true }).click();
        await page.getByText('Submit Answer', { exact: true }).click();
        await expect(agentBlocks(page, 'PICKED=Alpha').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-question');
    });

    test('stops a running turn', async ({ context, page }) => {
        test.setTimeout(600_000);
        await openLiveSession(page);

        await send(page, 'Write out the numbers from 1 to 5000, one per line. Then reply STOP-MARKER.');
        const action = page.getByTestId('composer-primary-action');
        await expect(page.getByTestId('composer-stop-glyph')).toBeVisible({ timeout: 60_000 });
        const box = await action.boundingBox();
        expect(box).not.toBeNull();
        await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(800);
        await page.mouse.up();
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 8_000 });
        await page.waitForTimeout(3_000);
        await expect(agentBlocks(page, 'STOP-MARKER')).toHaveCount(0);
        await screenshot(page, 'happy-agent-live-stop');
    });

    test('switches the profile env mid-session and rebuilds the provider without restarting', async ({ context, page }) => {
        test.setTimeout(600_000);
        const logPath = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_LOG;
        expect(logPath, 'the live lane must pass the session log path').toBeTruthy();
        const flagName = 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC';
        const baseFlag = process.env[flagName] ?? '1';
        const nextFlag = baseFlag === '1' ? '0' : '1';
        const profile = (id: string, name: string, flag: string) => ({
            id,
            name,
            environmentVariables: liveProfileEnv(flag),
            compatibility: { claude: true, codex: true, cursor: true, gemini: true },
        });
        const profiles = [
            profile('live-profile-a', 'Live Profile A', baseFlag),
            profile('live-profile-b', 'Live Profile B', nextFlag),
        ];
        await page.addInitScript(({ profiles }) => {
            const key = 'mmkv.default\\settings';
            localStorage.setItem(key, JSON.stringify({ settings: { profiles }, version: 1 }));
        }, { profiles });
        // The account settings sync is not what this test drives; keep it from replacing the
        // seeded profiles when the App applies the local profile choice.
        await page.route('**/v1/account/settings', async (route) => {
            if (route.request().method() === 'POST') {
                await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
            } else {
                await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: null, settingsVersion: 0 }) });
            }
        });
        await openLiveSession(page);
        const sessionId = new URL(page.url()).pathname.split('/')[2]!;

        await chooseLiveProfile(page, sessionId, 'Live Profile A');
        await send(page, 'Reply with exactly: PROFILE-A-OK');
        await expect(agentBlocks(page, 'PROFILE-A-OK').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });

        const profileChanges = () => {
            try {
                return (fs.readFileSync(logPath!, 'utf8').match(/profile env changed/g) ?? []).length;
            } catch {
                return 0;
            }
        };
        const beforeB = profileChanges();
        await chooseLiveProfile(page, sessionId, 'Live Profile B');
        await send(page, 'Reply with exactly: PROFILE-B-OK');
        await expect(agentBlocks(page, 'PROFILE-B-OK').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });
        await expect.poll(profileChanges, { timeout: 30_000 }).toBeGreaterThan(beforeB);
        await expect.poll(() => fs.readFileSync(logPath!, 'utf8'), { timeout: 30_000 })
            .toMatch(/profile env changed: provider=(?:claude|openai_compatible) model=/);
        await screenshot(page, 'happy-agent-live-profile-switch');
    });

    test('survives a daemon restart and recovers profile env and context on session restart', async ({ context, page }) => {
        test.setTimeout(600_000);
        const bundle = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_BUNDLE;
        const cliHome = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_CLI_HOME;
        const serverUrl = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SERVER_URL;
        const httpPort = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_DAEMON_HTTP_PORT;
        const lanPort = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_DAEMON_LAN_PORT;
        const logPath = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_LOG;
        expect(bundle, 'the live lane must pass the CLI bundle path').toBeTruthy();
        expect(cliHome, 'the live lane must pass the isolated CLI home').toBeTruthy();
        expect(serverUrl, 'the live lane must pass the isolated server URL').toBeTruthy();
        expect(httpPort, 'the live lane must pass the daemon HTTP port').toBeTruthy();
        expect(lanPort, 'the live lane must pass the daemon LAN port').toBeTruthy();
        expect(logPath, 'the live lane must pass the session log path').toBeTruthy();

        const cliEnv = {
            ...process.env,
            HAPPY_HOME_DIR: cliHome!,
            HAPPY_SERVER_URL: serverUrl!,
            HAPPY_DAEMON_HTTP_PORT: httpPort!,
            HAPPY_LAN_PORT: lanPort!,
        };
        const runCli = (args: string[]): string => {
            const result = spawnSync('bun', [bundle!, ...args], {
                env: cliEnv,
                encoding: 'utf8',
                timeout: 60_000,
            });
            if (result.status !== 0) {
                throw new Error(`happy ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
            }
            return result.stdout;
        };
        const daemonLogs = () => {
            const dir = path.join(cliHome!, 'logs');
            return fs.readdirSync(dir)
                .filter((name) => name.endsWith('-daemon.log'))
                .sort()
                .map((name) => path.join(dir, name));
        };
        const daemonUp = async (): Promise<number> => {
            try {
                const response = await fetch(`http://127.0.0.1:${httpPort}/`, { signal: AbortSignal.timeout(1000) });
                return response.status;
            } catch {
                return 0;
            }
        };
        const oldPid = Number(/-pid-(\d+)\.log$/.exec(logPath!)![1]);

        await openLiveSession(page);
        const sessionId = new URL(page.url()).pathname.split('/')[2]!;
        await send(page, 'Remember the code word COBALT-OTTER-731 for later. Reply exactly STORED-731.');
        await expect(agentBlocks(page, 'STORED-731').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });

        // A daemon restart keeps the session process alive and re-registers it over the socket.
        runCli(['daemon', 'stop']);
        await expect.poll(daemonUp, { timeout: 30_000 }).toBe(0);
        runCli(['daemon', 'start']);
        await expect.poll(daemonUp, { timeout: 30_000 }).toBeGreaterThan(0);
        await expect.poll(() => {
            const latest = daemonLogs().at(-1);
            return latest ? fs.readFileSync(latest, 'utf8') : '';
        }, { timeout: 30_000 }).toContain(`Session ${sessionId} registered`);
        expect(() => process.kill(oldPid, 0)).not.toThrow();

        // Restarting the session process is the recovery path: the new process starts bare and
        // must rebuild its provider env from the local log. The App profile is unset here, so
        // nothing in the follow-up message carries the env; the recovered context answers too.
        runCli(['daemon', 'restart-session', sessionId]);
        await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });
        await send(page, 'What was the code word? Reply with exactly the code word.');
        await expect(agentBlocks(page, 'COBALT-OTTER-731').first()).toBeVisible({ timeout: 120_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });

        const oldAlive = (() => {
            try {
                process.kill(oldPid, 0);
                return true;
            } catch {
                return false;
            }
        })();
        expect(oldAlive).toBe(false);
        await expect.poll(() => daemonLogs().map((file) => fs.readFileSync(file, 'utf8')).join('\n'), { timeout: 30_000 })
            .toContain('recovered profileId=live-profile-b');
        await screenshot(page, 'happy-agent-live-daemon-restart');
    });

    test('runs create_agent with a vault profile and uses its model', async ({ context, page }) => {
        const profileName = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_VAULT_PROFILE;
        const relayUrl = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_VAULT_RELAY_URL ?? 'http://127.0.0.1:18443';
        const machineId = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_VAULT_MACHINE_ID;
        const relayTag = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_VAULT_RELAY_TAG;
        const vaultId = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_VAULT_ID;
        const daemonLog = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_DAEMON_LOG;
        test.skip(!profileName || !vaultId || !machineId || !relayTag || !daemonLog, 'vault live lane is not configured');
        test.setTimeout(600_000);

        page.on('console', (message) => {
            const text = message.text();
            if (text.includes('vault') || text.includes('relay') || message.type() === 'error') {
                console.log(`[vault-live browser ${message.type()}] ${text.slice(0, 500)}`);
            }
        });
        page.on('pageerror', (error) => console.log(`[vault-live pageerror] ${error.message}`));
        page.on('request', (request) => {
            if (request.url().includes('/vault/')) {
                console.log(`[vault-live request] ${request.method()} ${request.url()}`);
            }
        });
        await page.setViewportSize({ width: 700, height: 900 });
        await seedIsolatedAuth(context, {
            channelPriority: ['relay', 'server'],
            relayEndpoints: {
                [machineId!]: {
                    machineId: machineId!,
                    baseUrl: `${relayUrl.replace(/\/+$/, '')}/r/${relayTag!}`,
                    source: 'published',
                    at: Date.now(),
                },
            },
        });
        await page.goto('/');
        const row = page.getByTestId(`session-row-${SESSION_ID}`);
        await expect(row).toBeVisible({ timeout: 60_000 });
        await row.click();
        await expect(page.getByPlaceholder('Type a message ...')).toBeVisible({ timeout: 60_000 });

        // The isolated App publishes its settings profiles to the local relay, and the daemon
        // pulls that snapshot before the child runs.
        const accountSecret = Buffer.from(devLoopAccount().secret, 'base64url');
        const accountKeyPair = nacl.sign.keyPair.fromSeed(accountSecret);
        const readHeaders = (): Record<string, string> => {
            const at = Date.now();
            const signature = nacl.sign.detached(
                new TextEncoder().encode(['happy-vault-v1.get', vaultId!, String(at)].join('\n')),
                accountKeyPair.secretKey,
            );
            return {
                'x-happy-account-pub': Buffer.from(accountKeyPair.publicKey).toString('base64'),
                'x-happy-account-at': String(at),
                'x-happy-account-sig': Buffer.from(signature).toString('base64'),
            };
        };
        await expect.poll(async () => {
            try {
                const response = await fetch(`${relayUrl.replace(/\/+$/, '')}/vault/${vaultId}`, {
                    headers: readHeaders(),
                });
                return response.status;
            } catch {
                return 0;
            }
        }, { timeout: 60_000 }).toBe(200);
        await expect.poll(() => {
            try {
                return fs.readFileSync(daemonLog!, 'utf8');
            } catch {
                return '';
            }
        }, { timeout: 90_000 }).toMatch(/\[profile-vault\] loaded version=\d+ profiles=2/);

        await page.getByTestId('composer-permission').click();
        await page.getByTestId('composer-permission-menu').getByText('Full Access', { exact: true }).click();
        await expect(page.getByTestId('composer-permission')).toContainText('Full Access');

        await send(
            page,
            `Use the create_agent tool with harness "happy", profile "${profileName}", description "Vault profile probe", and prompt "Reply with exactly VAULT-PROFILE-OK". After the sub-agent finishes, reply exactly VAULT-PARENT-DONE.`,
        );
        await expect(agentBlocks(page, 'VAULT-PARENT-DONE').first()).toBeVisible({ timeout: 180_000 });
        await expect(page.getByTestId('composer-stop-glyph')).toHaveCount(0, { timeout: 60_000 });

        const toolCard = page.locator('[data-testid^="tool-call-"]')
            .filter({ hasText: 'Vault profile probe' })
            .first();
        await expect(toolCard).toBeVisible({ timeout: 60_000 });
        await toolCard.click();
        await expect(page.getByTestId('subagent-chat')).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId('subagent-meta-identity')).toContainText('deepseek-v4-pro');
        await expect(page.getByTestId('subagent-chat')
            .locator('[data-testid^="agent-message-block-"]')
            .filter({ hasText: 'VAULT-PROFILE-OK' })
            .first()).toBeVisible({ timeout: 60_000 });
        await screenshot(page, 'happy-agent-live-vault-profile');
    });
});
