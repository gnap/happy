/**
 * DeepSeek happy-agent output-distribution regression.
 *
 * Runs the same small tool-using tasks against one or more happy-cli Bun bundles, drives each
 * isolated happy-agent session over the daemon LAN socket, and reads the session log to report
 * tool-call counts and final assistant text lengths.
 *
 * Prerequisites (all isolated under the dev loop; never the stable daemon):
 *   - isolated server running on HAPPY_DEV_LOOP_SERVER_URL (default http://127.0.0.1:3305)
 *   - paired CLI home at HAPPY_DEV_LOOP_CLI_HOME (default $HAPPY_DEV_LOOP_ROOT/.dev-loop/cli)
 *   - provider env: ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY
 *
 * Example:
 *   BENCH_BUNDLES="old=/path/to/old/dist/index.bun.mjs,new=/path/to/new/dist/index.bun.mjs" \
 *   BENCH_RUNS=3 node packages/happy-cli/scripts/deepseek-harness-regression.mjs
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomUUID } from 'node:crypto';

const LOOP_ROOT = process.env.HAPPY_DEV_LOOP_ROOT ?? process.cwd();
const CLI_HOME = process.env.HAPPY_DEV_LOOP_CLI_HOME ?? path.join(LOOP_ROOT, '.dev-loop/cli');
const ARTIFACTS_DIR = process.env.HAPPY_DEV_LOOP_ARTIFACTS ?? path.join(LOOP_ROOT, '.dev-loop/artifacts');
const SERVER_URL = process.env.HAPPY_DEV_LOOP_SERVER_URL ?? 'http://127.0.0.1:3305';
const DAEMON_URL = process.env.BENCH_DAEMON_URL ?? 'http://127.0.0.1:55682';
const DAEMON_HTTP_PORT = Number(new URL(DAEMON_URL).port || 55682);
const DAEMON_LAN_PORT = Number(process.env.BENCH_DAEMON_LAN_PORT ?? 55683);
const BENCH_MODEL = process.env.BENCH_MODEL ?? 'deepseek-v4-pro';
const BENCH_ROOT = process.env.BENCH_ROOT ?? '/tmp/happy-deepseek-bench';
const BUNDLES = Object.fromEntries(
  (process.env.BENCH_BUNDLES ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf('=');
      if (separator <= 0) throw new Error(`invalid BENCH_BUNDLES entry: ${entry}`);
      return [entry.slice(0, separator).trim(), entry.slice(separator + 1).trim()];
    }),
);

const RUNS = Number(process.env.BENCH_RUNS ?? '1');
const TIMEOUT_MS = Number(process.env.BENCH_TIMEOUT_MS ?? '120000');
const TASK_FILTER = process.env.BENCH_TASKS ? process.env.BENCH_TASKS.split(',').map((s) => s.trim()).filter(Boolean) : null;
const VERSION_FILTER = process.env.BENCH_VERSIONS
  ? process.env.BENCH_VERSIONS.split(',').map((s) => s.trim()).filter(Boolean)
  : Object.keys(BUNDLES);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => console.log(`[deepseek-bench] ${message}`);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(250);
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function daemonEnv(extra = {}) {
  return {
    ...process.env,
    HAPPY_HOME_DIR: CLI_HOME,
    HAPPY_SERVER_URL: SERVER_URL,
    HAPPY_DAEMON_HTTP_PORT: String(DAEMON_HTTP_PORT),
    HAPPY_LAN_PORT: String(DAEMON_LAN_PORT),
    HAPPY_LAN_ENABLED: 'true',
    ...extra,
  };
}

function cli(bundle, args, extraEnv = {}) {
  const cwd = path.resolve(path.dirname(bundle), '..');
  const result = spawnSync('bun', [bundle, ...args], {
    cwd,
    encoding: 'utf8',
    env: daemonEnv({ ...extraEnv, HAPPY_LAN_ENABLED: 'true' }),
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function listenersOn(port) {
  return spawnSync('lsof', ['-tiTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8' })
    .stdout.trim().split('\n').filter(Boolean);
}

async function stopDaemon(bundle) {
  try {
    cli(bundle, ['daemon', 'stop']);
  } catch { /* best effort */ }
  await sleep(500);
  for (const port of [DAEMON_HTTP_PORT, DAEMON_LAN_PORT]) {
    for (const pid of listenersOn(port)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ }
    }
  }
  await waitFor(() => listenersOn(DAEMON_HTTP_PORT).length === 0 && listenersOn(DAEMON_LAN_PORT).length === 0, 5_000, `ports ${DAEMON_HTTP_PORT}/${DAEMON_LAN_PORT} free`);
}

async function startDaemon(bundle) {
  await stopDaemon(bundle);
  const started = cli(bundle, ['daemon', 'start']);
  if (started.status !== 0) {
    throw new Error(`daemon start failed: ${started.stderr || started.stdout}`);
  }
  await waitFor(async () => {
    try {
      const response = await fetch(`${DAEMON_URL}/`);
      return response.status < 500;
    } catch {
      return false;
    }
  }, 30_000, 'isolated daemon');
}

function pickProviderEnv() {
  const keys = [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'API_TIMEOUT_MS',
  ];
  const env = Object.fromEntries(keys
    .filter((key) => typeof process.env[key] === 'string' && process.env[key].trim().length > 0)
    .map((key) => [key, process.env[key]]));
  assert(env.ANTHROPIC_BASE_URL, 'missing ANTHROPIC_BASE_URL');
  assert(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY, 'missing Anthropic/DeepSeek auth token');
  env.ANTHROPIC_MODEL = BENCH_MODEL;
  env.ANTHROPIC_DEFAULT_MODEL = BENCH_MODEL;
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = BENCH_MODEL;
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = BENCH_MODEL;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.API_TIMEOUT_MS = '600000';
  return env;
}

const TASKS = {
  read_sum: {
    prompt: 'Read `numbers.txt` in the workspace, calculate the sum of all integers in the file, and reply with only the integer sum. Do not modify any files.',
    setup(dir) {
      fs.writeFileSync(path.join(dir, 'numbers.txt'), '12\n30\n8\n100\n');
    },
    check(text, dir, nodeResult) {
      return { success: /\b150\b/.test(text), exact: text.trim() === '150' };
    },
  },
  list_ts: {
    prompt: 'Count how many `.ts` files exist under the `src/` directory recursively, then reply with only the number. Do not modify any files.',
    setup(dir) {
      fs.mkdirSync(path.join(dir, 'src/nested'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/alpha.ts'), 'export const alpha = 1;\n');
      fs.writeFileSync(path.join(dir, 'src/nested/beta.ts'), 'export const beta = 2;\n');
      fs.writeFileSync(path.join(dir, 'src/gamma.js'), 'export const gamma = 3;\n');
      fs.writeFileSync(path.join(dir, 'README.md'), '# benchmark workspace\n');
    },
    check(text) {
      return { success: /(?:^|[^0-9])2(?:[^0-9]|$)/.test(text), exact: text.trim() === '2' };
    },
  },
  fix_counter: {
    prompt: 'Fix the bug in `counter.mjs` in the workspace so that running `node counter.mjs` prints `COUNTER-OK`, then reply with a single concise sentence describing the fix. Do not change the test expectation.',
    setup(dir) {
      fs.writeFileSync(path.join(dir, 'counter.mjs'), [
        'function count(n) {',
        '  let total = 0;',
        '  for (let i = 0; i <= n; i += 1) {',
        '    total += i;',
        '  }',
        '  return total;',
        '}',
        "if (count(4) !== 6) {",
        "  throw new Error('expected 6, got ' + count(4));",
        '}',
        "console.log('COUNTER-OK');",
        '',
      ].join('\n'));
    },
    check(text, dir, nodeResult) {
      const ok = nodeResult.status === 0 && nodeResult.stdout.includes('COUNTER-OK');
      return { success: ok && text.trim().length > 0, exact: text.trim().split(/[.!?]/).filter((s) => s.trim()).length === 1 };
    },
  },
  exact_reply: {
    prompt: 'Reply with exactly: DEEPSEEK-READY',
    setup() { /* no files */ },
    check(text) {
      return { success: text.includes('DEEPSEEK-READY'), exact: text.trim() === 'DEEPSEEK-READY' };
    },
  },
};

const machineId = readJson(path.join(CLI_HOME, 'settings.json')).machineId;
const credentials = readJson(path.join(CLI_HOME, 'access.key'));
const machineKey = Buffer.from(credentials.encryption.machineKey, 'base64');
assert(machineId && machineKey.length === 32, 'isolated CLI home is missing machine identity');

function sessionKeyFile(tag) {
  const name = createHash('sha256').update(tag).digest('hex').slice(0, 32);
  return path.join(CLI_HOME, `session-key-${name}`);
}

function sessionLogDir(tag) {
  const name = createHash('sha256').update(`${tag}:${machineId}`).digest('hex').slice(0, 32);
  return path.join(CLI_HOME, 'session-log', name);
}

function encryptUserContent(raw, key) {
  const nonce = Buffer.from(randomUUID().replaceAll('-', '').slice(0, 24), 'hex');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const plaintext = Buffer.from(JSON.stringify(raw), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([0]), nonce, encrypted, tag]);
}

function decryptSessionContent(base64, key) {
  const bundle = Buffer.from(base64, 'base64');
  if (bundle.length < 1 + 12 + 16 || bundle[0] !== 0) return null;
  const nonce = bundle.subarray(1, 13);
  const authTag = bundle.subarray(bundle.length - 16);
  const ciphertext = bundle.subarray(13, bundle.length - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(authTag);
    return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

function readSessionLog(tag, key) {
  const dir = sessionLogDir(tag);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  const byId = new Map();
  let order = 0;
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (typeof entry.c !== 'string') continue;
      const payload = decryptSessionContent(entry.c, key);
      if (!payload || payload.role !== 'session' || !payload.content || typeof payload.content !== 'object') continue;
      const content = payload.content;
      if (content.role !== 'agent' || content.subagent) continue;
      const id = content.id ?? entry.id ?? `idx-${order}`;
      const prior = byId.get(id);
      if (!prior) {
        byId.set(id, { entry, content, order: order++ });
      } else if (entry.dir === 'out' && prior.entry.dir !== 'out') {
        byId.set(id, { entry, content, order: prior.order });
      }
    }
  }
  return [...byId.values()].sort((a, b) => {
    const at = typeof a.content.time === 'number' ? a.content.time : a.entry.at ?? 0;
    const bt = typeof b.content.time === 'number' ? b.content.time : b.entry.at ?? 0;
    return at - bt || a.order - b.order;
  });
}

async function lanChallenge() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(`http://127.0.0.1:${DAEMON_LAN_PORT}/lan/challenge`, { method: 'POST' });
    if (response.status === 200) return (await response.json()).nonce;
    if (response.status === 429) {
      await sleep(5_000);
      continue;
    }
    throw new Error(`LAN challenge failed: ${response.status}`);
  }
  throw new Error('LAN challenge rate limited');
}

async function sendLanMessage(sessionAddress, localId, contentBase64) {
  const nonce = await lanChallenge();
  const proof = createHmac('sha256', machineKey).update(`v1.proof.${nonce}`).digest('base64url');
  const url = `ws://127.0.0.1:${DAEMON_LAN_PORT}/lan/socket?nonce=${encodeURIComponent(nonce)}&proof=${encodeURIComponent(proof)}`;
  const ws = new WebSocket(url);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LAN socket open timeout')), 10_000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('LAN socket error')); }, { once: true });
    });
    const delivered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LAN delivery verdict timeout')), 15_000);
      ws.addEventListener('message', (event) => {
        let frame;
        try { frame = JSON.parse(String(event.data)); } catch { return; }
        if (frame?.event === 'delivered' && frame?.payload?.localId === localId) {
          clearTimeout(timer);
          resolve(frame.payload.delivered === true);
        }
      });
    });
    ws.send(JSON.stringify({
      event: 'send',
      payload: { sessionId: sessionAddress, localId, content: contentBase64 },
    }));
    const ok = await delivered;
    if (!ok) throw new Error('session rejected the LAN user message');
  } finally {
    try { ws.close(); } catch { /* gone */ }
  }
}

async function spawnSession(version, taskName, runIndex, dir, providerEnv) {
  await fsp.mkdir(dir, { recursive: true });
  const response = await fetch(`${DAEMON_URL}/spawn-session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      directory: dir,
      agent: 'happy-agent',
      environmentVariables: providerEnv,
      expect: 'accepted',
    }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.accepted) {
    throw new Error(`spawn failed ${response.status}: ${JSON.stringify(body)}`);
  }
  const tagHint = body.tag ?? body.ref;
  const stateFile = path.join(CLI_HOME, 'daemon.state.json');
  const row = await waitFor(() => {
    try {
      const state = readJson(stateFile);
      return Object.entries(state.sessions ?? {})
        .map(([key, row]) => ({ key, ...row }))
        .find((entry) =>
          entry.directory === dir
          || (tagHint && entry.sessionTag === tagHint)
          || (body.ref && entry.sessionId === body.ref));
    } catch {
      return null;
    }
  }, 60_000, 'session registration in daemon state');
  return { tag: row.sessionTag, address: row.serverSessionId ?? row.sessionUid ?? row.key, pid: row.pid, row, body };
}

async function archiveSession(bundle, address) {
  try {
    return cli(bundle, ['daemon', 'archive-session', address]);
  } catch (error) {
    return { status: 1, stdout: '', stderr: String(error) };
  }
}

async function runOne(version, bundle, taskName, runIndex, providerEnv, runRoot) {
  const task = TASKS[taskName];
  const dir = path.join(runRoot, version, `${taskName}-${runIndex}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  task.setup(dir);

  const startedAt = Date.now();
  let session;
  let result;
  try {
    session = await spawnSession(version, taskName, runIndex, dir, providerEnv);
    const keyPath = sessionKeyFile(session.tag);
    await waitFor(() => fs.existsSync(keyPath), 20_000, 'session key file');
    const key = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    assert(key.length === 32, `invalid session key length ${key.length}`);

    const ready = await waitFor(() => {
      const entries = readSessionLog(session.tag, key);
      return entries.some((entry) => entry.content.ev?.t === 'start') ? entries : null;
    }, 60_000, 'session start envelope');
    const beforeTurnEnds = ready.filter((entry) => entry.content.ev?.t === 'turn-end').length;

    const localId = randomUUID();
    const raw = {
      role: 'user',
      content: { type: 'text', text: task.prompt },
      meta: {
        sentFrom: 'web',
        permissionMode: 'bypassPermissions',
        model: 'default',
        profileId: null,
        appMessageId: localId,
      },
    };
    const encrypted = encryptUserContent(raw, key).toString('base64');
    const sentAt = Date.now();
    await sendLanMessage(session.address, localId, encrypted);

    let timedOut = false;
    let entries = [];
    try {
      const deadline = Date.now() + TIMEOUT_MS;
      for (;;) {
        entries = readSessionLog(session.tag, key);
        const turnEnds = entries.filter((entry) => entry.content.ev?.t === 'turn-end').length;
        if (turnEnds > beforeTurnEnds) break;
        if (Date.now() > deadline) {
          timedOut = true;
          break;
        }
        await sleep(250);
      }
    } catch (error) {
      timedOut = true;
    }
    const elapsedMs = Date.now() - sentAt;

    const mainEntries = entries.length > 0 ? entries : ready;
    const turnEnds = timedOut ? [] : mainEntries.filter((entry) => entry.content.ev?.t === 'turn-end');
    const lastTurnEnd = turnEnds.at(-1)?.content;
    const turnId = lastTurnEnd?.turn ?? mainEntries.at(-1)?.content.turn;
    const turnEntries = turnId
      ? mainEntries.filter((entry) => entry.content.turn === turnId)
      : mainEntries;

    const toolStarts = turnEntries.filter((entry) => entry.content.ev?.t === 'tool-call-start');
    const toolNames = toolStarts.map((entry) => entry.content.ev?.name ?? 'unknown');
    const textEntries = turnEntries.filter((entry) => entry.content.ev?.t === 'text');
    const answerTexts = textEntries.filter((entry) => entry.content.ev?.thinking !== true);
    const thinkingTexts = textEntries.filter((entry) => entry.content.ev?.thinking === true);
    const finalText = answerTexts.length > 0 ? String(answerTexts.at(-1).content.ev?.text ?? '') : '';
    const totalAnswerText = answerTexts.map((entry) => String(entry.content.ev?.text ?? '')).join('\n');
    const thinkingLength = thinkingTexts.reduce((sum, entry) => sum + String(entry.content.ev?.text ?? '').length, 0);

    const nodeResult = taskName === 'fix_counter'
      ? spawnSync('node', ['counter.mjs'], { cwd: dir, encoding: 'utf8', timeout: 15_000 })
      : { status: 0, stdout: '', stderr: '' };
    const check = task.check(finalText, dir, nodeResult);

    result = {
      ok: true,
      version,
      task: taskName,
      run: runIndex,
      timedOut,
      success: check.success,
      exact: check.exact,
      toolCalls: toolStarts.length,
      toolNames,
      finalText,
      finalTextLength: finalText.length,
      finalTextTrimmedLength: finalText.trim().length,
      totalAnswerTextLength: totalAnswerText.length,
      thinkingLength,
      answerTextEvents: answerTexts.length,
      textEvents: textEntries.length,
      elapsedMs,
      usage: lastTurnEnd?.ev?.usage ?? null,
      turnEndStatus: lastTurnEnd?.ev?.status ?? null,
      turnEndReason: lastTurnEnd?.ev?.reason ?? null,
      fixExitCode: taskName === 'fix_counter' ? nodeResult.status : null,
      fixStdout: taskName === 'fix_counter' ? String(nodeResult.stdout ?? '').trim() : null,
      fixStderr: taskName === 'fix_counter' ? String(nodeResult.stderr ?? '').trim().slice(0, 500) : null,
      sessionId: session.address,
      sessionTag: session.tag,
      directory: dir,
    };
  } catch (error) {
    result = {
      ok: false,
      version,
      task: taskName,
      run: runIndex,
      timedOut: false,
      success: false,
      error: error instanceof Error ? error.stack ?? error.message : String(error),
      elapsedMs: Date.now() - startedAt,
      sessionId: session?.address ?? null,
      sessionTag: session?.tag ?? null,
      directory: dir,
    };
  } finally {
    if (session) {
      await archiveSession(bundle, session.address);
      for (let attempt = 0; attempt < 25; attempt++) {
        try {
          process.kill(session.pid, 0);
        } catch {
          break;
        }
        await sleep(200);
      }
      try { process.kill(session.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  const summary = result.ok
    ? `${result.toolCalls} tools, final=${result.finalTextTrimmedLength}ch, ${result.success ? 'OK' : 'FAIL'}${result.timedOut ? ' (timeout)' : ''}, ${result.elapsedMs}ms`
    : `ERROR: ${result.error?.split('\n')[0]}`;
  log(`${version}/${taskName}#${runIndex}: ${summary}`);
  return result;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.version}:${row.task}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const perTask = {};
  for (const [key, group] of groups) {
    const okRows = group.filter((row) => row.ok);
    const toolCounts = okRows.filter((r) => !r.timedOut).map((r) => r.toolCalls);
    const lengths = okRows.filter((r) => !r.timedOut).map((r) => r.finalTextTrimmedLength);
    perTask[key] = {
      n: group.length,
      successRate: group.filter((r) => r.success).length / group.length,
      errorCount: group.filter((r) => !r.ok).length,
      timeoutCount: group.filter((r) => r.timedOut).length,
      toolCallsMean: toolCounts.length ? toolCounts.reduce((a, b) => a + b, 0) / toolCounts.length : null,
      toolCallsMedian: median(toolCounts),
      finalTextLenMean: lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : null,
      finalTextLenMedian: median(lengths),
      finalTextLenMin: lengths.length ? Math.min(...lengths) : null,
      finalTextLenMax: lengths.length ? Math.max(...lengths) : null,
    };
  }
  const overall = {};
  for (const version of [...new Set(rows.map((r) => r.version))]) {
    const group = rows.filter((r) => r.version === version);
    const okRows = group.filter((row) => row.ok && !row.timedOut);
    const toolCounts = okRows.map((r) => r.toolCalls);
    const lengths = okRows.map((r) => r.finalTextTrimmedLength);
    overall[version] = {
      n: group.length,
      successRate: group.filter((r) => r.success).length / group.length,
      errors: group.filter((r) => !r.ok).length,
      timeouts: group.filter((r) => r.timedOut).length,
      toolCallsTotal: toolCounts.reduce((a, b) => a + b, 0),
      toolCallsMean: toolCounts.length ? toolCounts.reduce((a, b) => a + b, 0) / toolCounts.length : null,
      toolCallsMedian: median(toolCounts),
      finalTextLenMean: lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : null,
      finalTextLenMedian: median(lengths),
    };
  }
  return { overall, perTask };
}

async function main() {
  const health = await fetch(`${SERVER_URL}/health`).catch(() => null);
  assert(health && health.ok, 'isolated server is not running on 3305');
  const providerEnv = pickProviderEnv();
  assert(Object.keys(BUNDLES).length > 0, 'set BENCH_BUNDLES="old=/path/old/index.bun.mjs,new=/path/new/index.bun.mjs"');
  log(`runs=${RUNS}, timeout=${TIMEOUT_MS}ms, versions=${VERSION_FILTER.join(',')}, tasks=${(TASK_FILTER ?? Object.keys(TASKS)).join(',')}`);
  log(`model=${providerEnv.ANTHROPIC_MODEL}, base host=${new URL(providerEnv.ANTHROPIC_BASE_URL).host}`);
  for (const version of VERSION_FILTER) {
    assert(BUNDLES[version], `unknown version ${version}`);
    assert(fs.existsSync(BUNDLES[version]), `${version} bundle missing: ${BUNDLES[version]}`);
  }

  const runRoot = path.join(BENCH_ROOT, new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(runRoot, { recursive: true });
  const rows = [];
  const taskNames = TASK_FILTER ?? Object.keys(TASKS);

  for (const version of VERSION_FILTER) {
    const bundle = BUNDLES[version];
    assert(bundle, `unknown version ${version}`);
    log(`starting ${version} daemon`);
    await startDaemon(bundle);
    let daemonLog = '';
    try {
      const logs = fs.readdirSync(path.join(CLI_HOME, 'logs'))
        .filter((name) => name.endsWith('-daemon.log'))
        .map((name) => ({ name, time: fs.statSync(path.join(CLI_HOME, 'logs', name)).mtimeMs }))
        .sort((a, b) => b.time - a.time);
      daemonLog = logs[0] ? path.join(CLI_HOME, 'logs', logs[0].name) : '';
    } catch { /* optional */ }

    for (const taskName of taskNames) {
      assert(TASKS[taskName], `unknown task ${taskName}`);
      for (let run = 1; run <= RUNS; run++) {
        rows.push(await runOne(version, bundle, taskName, run, providerEnv, runRoot));
      }
    }
    log(`stopping ${version} daemon`);
    await stopDaemon(bundle);
    if (daemonLog) {
      // Keep the daemon log path in the result for traceability.
      for (const row of rows) if (row.version === version) row.daemonLog = daemonLog;
    }
  }

  const summary = summarize(rows);
  const output = {
    generatedAt: new Date().toISOString(),
    config: {
      model: providerEnv.ANTHROPIC_MODEL,
      baseHost: new URL(providerEnv.ANTHROPIC_BASE_URL).host,
      runs: RUNS,
      timeoutMs: TIMEOUT_MS,
      versions: VERSION_FILTER,
      tasks: taskNames,
      machineId,
      bundles: BUNDLES,
    },
    summary,
    rows,
  };
  const outputFile = path.join(ARTIFACTS_DIR, `deepseek-harness-regression-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify(output, null, 2) + '\n');
  fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outputFile, summary }, null, 2));
}

main().catch((error) => {
  console.error(`[deepseek-bench] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
