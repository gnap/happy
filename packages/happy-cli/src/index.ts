#!/usr/bin/env node

/**
 * CLI entry point for happy command
 * 
 * Simple argument parsing without any CLI framework dependencies
 */

// Set IPv4 for all HTTPS before any other imports that may hit the server (auth, api, etc.)
import { installSidecar, uninstallSidecar } from '@/daemon/sidecarInstall';
import '@/configuration'

import chalk from 'chalk'
import { runClaude, StartOptions } from '@/claude/runClaude'
import { logger } from './ui/logger'
import { readCredentials, readSettings } from './persistence'
import { authAndSetupMachineIfNeeded } from './ui/auth'
import { BUILD_VERSION } from './version'
import { z } from 'zod'
import { runSidecar } from '@/daemon/sidecarClient';
import { startDaemon } from './daemon/run'
import { checkIfDaemonRunningAndCleanupStaleState, isDaemonRunningCurrentlyInstalledHappyVersion, stopDaemon } from './daemon/controlClient'
import { getLatestDaemonLog } from './ui/logger'
import { killRunawayHappyProcesses } from './daemon/doctor'
import { install } from './daemon/install'
import { uninstall } from './daemon/uninstall'
import { ApiClient } from './api/api'
import { runDoctorCommand } from './ui/doctor'
import { stopDaemonSession } from './daemon/controlClient'
import { handleAuthCommand } from './commands/auth'
import { handleConnectCommand } from './commands/connect'
import { handleSandboxCommand } from './commands/sandbox'
import { handleMemoryCommand } from './commands/memory'
import { handleCliProxyCommand } from './commands/cliProxy'
import { handleServicesCommand } from './services/cli'
import { parseResumeAfterSeqValue } from '@/utils/resumeAfterSeq'
import { spawnHappyCLI } from './utils/spawnHappyCLI'
import { claudeCliPath } from './claude/claudeLocal'
import { execFileSync } from 'node:child_process'
import { extractNoSandboxFlag, extractSandboxConfigFlag } from './utils/sandboxFlags'
import { sendA2aMessage } from './daemon/sendA2aMessage'
import { captureSpawnProxyEnv } from './utils/networkProxy'


(async () => {
  // Before anything can reach the server: a SOCKS5 hop in this process's environment belongs to
  // the agent, and axios would otherwise rewrite its own control-plane requests to use it and
  // fail with "protocol mismatch" before a session exists. See captureSpawnProxyEnv.
  captureSpawnProxyEnv()

  const args = process.argv.slice(2)
  const cliStartTime = Date.now()

  // If --version is passed - do not log, its likely daemon inquiring about our version
  if (!args.includes('--version')) {
    logger.debug('Starting happy CLI with args: ', process.argv)
  }

  // Check if first argument is a subcommand
  const subcommand = args[0]

  if (subcommand === 'doctor') {
    // Check for clean subcommand
    if (args[1] === 'clean') {
      const result = await killRunawayHappyProcesses()
      console.log(`Cleaned up ${result.killed} runaway processes`)
      if (result.errors.length > 0) {
        console.log('Errors:', result.errors)
      }
      process.exit(0)
    }
    await runDoctorCommand();
    return;
  } else if (subcommand === 'auth') {
    // Handle auth subcommands
    try {
      await handleAuthCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'connect') {
    // Handle connect subcommands
    try {
      await handleConnectCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'memory') {
    try {
      await handleMemoryCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
      if (process.env.DEBUG) {
        console.error(error);
      }
      process.exit(1);
    }
    return;
  } else if (subcommand === 'sandbox') {
    try {
      await handleSandboxCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'bye') {
    console.log('Bye!');
    process.exit(0);
  } else if (subcommand === 'sessions') {
    const sessionsSub = args[1];
    if (sessionsSub === 'list') {
      const checkId = args[2]; // optional: e.g. 88206
      const { readCredentials } = await import('./persistence');
      const credentials = await readCredentials();
      if (!credentials) {
        console.error(chalk.red('Not authenticated. Run happy auth first.'));
        process.exit(1);
      }
      try {
        const { listServerSessions } = await import('./api/listServerSessions');
        const sessions = await listServerSessions(credentials);
        if (checkId !== undefined) {
          const found = sessions.find((s) => String(s.id) === String(checkId));
          if (found) {
            console.log(`Session ${checkId} exists. active=${found.active} activeAt=${found.activeAt} createdAt=${found.createdAt} path=${found.path ?? '?'} tag=${found.tag ? found.tag.slice(0, 8) + '...' : '?'}`);
          } else {
            console.log(`Session ${checkId} not found in server list (${sessions.length} sessions).`);
          }
        } else {
          console.log(`Sessions from server (${sessions.length}):`);
          for (const s of sessions) {
            const pathStr = s.path ?? '?';
            const tagStr = s.tag ? s.tag.slice(0, 8) + (s.tagReliable ? '...' : '...(ambiguous)') : '?';
            const restartable = s.path && s.tag && s.tagReliable ? '  [restartable]' : '';
            console.log(`  ${s.id}  active=${s.active}  path=${pathStr}  tag=${tagStr}${restartable}`);
          }
        }
      } catch (err: unknown) {
        const { default: axios } = await import('axios');
        const msg = axios.isAxiosError(err) ? (err.response?.data ?? err.message) : (err instanceof Error ? err.message : String(err));
        console.error(chalk.red('Failed to fetch sessions:'), msg);
        process.exit(1);
      }
      return;
    }
    console.error(chalk.red('Usage: happy sessions list [sessionId]'));
    process.exit(1);
  } else if (subcommand === 'codex') {
    // Handle codex command
    try {
      const { runCodex } = await import('@/codex/runCodex');
      
      // Parse startedBy argument
      let startedBy: 'daemon' | 'terminal' | undefined = undefined;
      let resumeSessionTag: string | undefined = undefined;
      let resumeAfterSeq: number | undefined = undefined;
      const codexArgs = extractNoSandboxFlag(args.slice(1));
      for (let i = 0; i < codexArgs.args.length; i++) {
        if (codexArgs.args[i] === '--started-by') {
          startedBy = codexArgs.args[++i] as 'daemon' | 'terminal';
        } else if (codexArgs.args[i] === '--resume-session-tag' && codexArgs.args[i + 1]) {
          resumeSessionTag = codexArgs.args[++i];
        } else if (codexArgs.args[i] === '--resume-after-seq' && codexArgs.args[i + 1]) {
          const parsed = parseResumeAfterSeqValue(codexArgs.args[++i]);
          if (parsed !== undefined) {
            resumeAfterSeq = parsed;
          }
        }
      }
      
      const {
        credentials
      } = await authAndSetupMachineIfNeeded();
      const sandboxConfig = extractSandboxConfigFlag(codexArgs.args);
      await runCodex({ credentials, startedBy, noSandbox: codexArgs.noSandbox, sandboxOverride: sandboxConfig.sandboxConfig, resumeSessionTag, resumeAfterSeq });
      // Do not force exit here; allow instrumentation to show lingering handles
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'cursor') {
    // Handle cursor command (happy cursor path; ACP path is "happy acp cursor")
    try {
      const { runCursor } = await import('@/cursor/runCursor');

      // Parse cursor options: --started-by, --cwd, --resume/-r, --resume-session-tag, --max-mode
      let startedBy: 'daemon' | 'terminal' | undefined = undefined;
      let workspaceRoot: string | undefined = undefined;
      let resumeSession = false;
      let resumeSessionTag: string | undefined = undefined;
      let resumeAfterSeq: number | undefined = undefined;
      let maxMode: boolean | null = null;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--started-by') {
          startedBy = args[++i] as 'daemon' | 'terminal';
        } else if (args[i] === '--cwd' && args[i + 1]) {
          workspaceRoot = args[++i];
        } else if (args[i] === '--resume' || args[i] === '-r') {
          resumeSession = true;
        } else if (args[i] === '--resume-session-tag' && args[i + 1]) {
          resumeSessionTag = args[++i];
        } else if (args[i] === '--resume-after-seq' && args[i + 1]) {
          const parsed = parseResumeAfterSeqValue(args[++i]);
          if (parsed !== undefined) {
            resumeAfterSeq = parsed;
          }
        } else if (args[i] === '--max-mode') {
          maxMode = true;
        } else if (args[i] === '--no-max-mode') {
          maxMode = false;
        }
      }

      const { credentials } = await authAndSetupMachineIfNeeded();

      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        const daemonProcess = spawnHappyCLI(['daemon', 'start-sync'], {
          detached: true,
          stdio: 'ignore',
          env: process.env
        });
        daemonProcess.unref();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runCursor({ credentials, startedBy, workspaceRoot, resumeSession, resumeSessionTag, resumeAfterSeq, maxMode, cliStartTime });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
      if (process.env.DEBUG) {
        console.error(error);
      }
      process.exit(1);
    }
    return;
  } else if (subcommand === 'gemini') {
    // Handle gemini subcommands
    const geminiSubcommand = args[1];
    
    // Handle "happy gemini model set <model>" command
    if (geminiSubcommand === 'model' && args[2] === 'set' && args[3]) {
      const modelName = args[3];
      const validModels = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
      
      if (!validModels.includes(modelName)) {
        console.error(`Invalid model: ${modelName}`);
        console.error(`Available models: ${validModels.join(', ')}`);
        process.exit(1);
      }
      
      try {
        const { existsSync, readFileSync, writeFileSync, mkdirSync } = require('fs');
        const { join } = require('path');
        const { homedir } = require('os');
        
        const configDir = join(homedir(), '.gemini');
        const configPath = join(configDir, 'config.json');
        
        // Create directory if it doesn't exist
        if (!existsSync(configDir)) {
          mkdirSync(configDir, { recursive: true });
        }
        
        // Read existing config or create new one
        let config: any = {};
        if (existsSync(configPath)) {
          try {
            config = JSON.parse(readFileSync(configPath, 'utf-8'));
          } catch (error) {
            // Ignore parse errors, start fresh
            config = {};
          }
        }
        
        // Update model in config
        config.model = modelName;
        
        // Write config back
        writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
        console.log(`✓ Model set to: ${modelName}`);
        console.log(`  Config saved to: ${configPath}`);
        console.log(`  This model will be used in future sessions.`);
        process.exit(0);
      } catch (error) {
        console.error('Failed to save model configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini model get" command
    if (geminiSubcommand === 'model' && args[2] === 'get') {
      try {
        const { existsSync, readFileSync } = require('fs');
        const { join } = require('path');
        const { homedir } = require('os');
        
        const configPaths = [
          join(homedir(), '.gemini', 'config.json'),
          join(homedir(), '.config', 'gemini', 'config.json'),
        ];
        
        let model: string | null = null;
        for (const configPath of configPaths) {
          if (existsSync(configPath)) {
            try {
              const config = JSON.parse(readFileSync(configPath, 'utf-8'));
              model = config.model || config.GEMINI_MODEL || null;
              if (model) break;
            } catch (error) {
              // Ignore parse errors
            }
          }
        }
        
        if (model) {
          console.log(`Current model: ${model}`);
        } else if (process.env.GEMINI_MODEL) {
          console.log(`Current model: ${process.env.GEMINI_MODEL} (from GEMINI_MODEL env var)`);
        } else {
          console.log('Current model: gemini-2.5-pro (default)');
        }
        process.exit(0);
      } catch (error) {
        console.error('Failed to read model configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini project set <project-id>" command
    if (geminiSubcommand === 'project' && args[2] === 'set' && args[3]) {
      const projectId = args[3];
      
      try {
        const { saveGoogleCloudProjectToConfig } = await import('@/gemini/utils/config');
        const { readCredentials } = await import('@/persistence');
        const { ApiClient } = await import('@/api/api');
        
        // Try to get current user email from Happy cloud token
        let userEmail: string | undefined = undefined;
        try {
          const credentials = await readCredentials();
          if (credentials) {
            const api = await ApiClient.create(credentials);
            const vendorToken = await api.getVendorToken('gemini');
            if (vendorToken?.oauth?.id_token) {
              const parts = vendorToken.oauth.id_token.split('.');
              if (parts.length === 3) {
                const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
                userEmail = payload.email;
              }
            }
          }
        } catch {
          // If we can't get email, project will be saved globally
        }
        
        saveGoogleCloudProjectToConfig(projectId, userEmail);
        console.log(`✓ Google Cloud Project set to: ${projectId}`);
        if (userEmail) {
          console.log(`  Linked to account: ${userEmail}`);
        }
        console.log(`  This project will be used for Google Workspace accounts.`);
        process.exit(0);
      } catch (error) {
        console.error('Failed to save project configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini project get" command
    if (geminiSubcommand === 'project' && args[2] === 'get') {
      try {
        const { readGeminiLocalConfig } = await import('@/gemini/utils/config');
        const config = readGeminiLocalConfig();
        
        if (config.googleCloudProject) {
          console.log(`Current Google Cloud Project: ${config.googleCloudProject}`);
          if (config.googleCloudProjectEmail) {
            console.log(`  Linked to account: ${config.googleCloudProjectEmail}`);
          } else {
            console.log(`  Applies to: all accounts (global)`);
          }
        } else if (process.env.GOOGLE_CLOUD_PROJECT) {
          console.log(`Current Google Cloud Project: ${process.env.GOOGLE_CLOUD_PROJECT} (from env var)`);
        } else {
          console.log('No Google Cloud Project configured.');
          console.log('');
          console.log('If you see "Authentication required" error, you may need to set a project:');
          console.log('  happy gemini project set <your-project-id>');
          console.log('');
          console.log('This is required for Google Workspace accounts.');
          console.log('Guide: https://goo.gle/gemini-cli-auth-docs#workspace-gca');
        }
        process.exit(0);
      } catch (error) {
        console.error('Failed to read project configuration:', error);
        process.exit(1);
      }
    }
    
    // Handle "happy gemini project" (no subcommand) - show help
    if (geminiSubcommand === 'project' && !args[2]) {
      console.log('Usage: happy gemini project <command>');
      console.log('');
      console.log('Commands:');
      console.log('  set <project-id>   Set Google Cloud Project ID');
      console.log('  get                Show current Google Cloud Project ID');
      console.log('');
      console.log('Google Workspace accounts require a Google Cloud Project.');
      console.log('If you see "Authentication required" error, set your project ID.');
      console.log('');
      console.log('Guide: https://goo.gle/gemini-cli-auth-docs#workspace-gca');
      process.exit(0);
    }
    
    // Handle gemini command (ACP-based agent)
    try {
      const { runGemini } = await import('@/gemini/runGemini');
      
      // Parse startedBy argument
      let startedBy: 'daemon' | 'terminal' | undefined = undefined;
      let resumeSessionTag: string | undefined = undefined;
      let resumeAfterSeq: number | undefined = undefined;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--started-by') {
          startedBy = args[++i] as 'daemon' | 'terminal';
        } else if (args[i] === '--resume-session-tag' && args[i + 1]) {
          resumeSessionTag = args[++i];
        } else if (args[i] === '--resume-after-seq' && args[i + 1]) {
          const parsed = parseResumeAfterSeqValue(args[++i]);
          if (parsed !== undefined) {
            resumeAfterSeq = parsed;
          }
        }
      }
      
      const {
        credentials
      } = await authAndSetupMachineIfNeeded();

      // Auto-start daemon for gemini (same as claude)
      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        const daemonProcess = spawnHappyCLI(['daemon', 'start-sync'], {
          detached: true,
          stdio: 'ignore',
          env: process.env
        });
        daemonProcess.unref();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      const geminiSandbox = extractSandboxConfigFlag(args);
      await runGemini({ credentials, startedBy, sandboxOverride: geminiSandbox.sandboxConfig, resumeSessionTag, resumeAfterSeq });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'acp') {
    try {
      const { runAcp, resolveAcpAgentConfig } = await import('@/agent/acp');

      let startedBy: 'daemon' | 'terminal' | undefined = undefined;
      let verbose = false;
      let resumeSessionTag: string | undefined = undefined;
      let resumeAfterSeq: number | undefined = undefined;
      const acpArgs: string[] = [];
      let customCommandMode = false;
      for (let i = 1; i < args.length; i++) {
        if (!customCommandMode && args[i] === '--started-by') {
          startedBy = args[++i] as 'daemon' | 'terminal';
          continue;
        }
        if (!customCommandMode && args[i] === '--resume-session-tag' && args[i + 1]) {
          resumeSessionTag = args[++i];
          continue;
        }
        if (!customCommandMode && args[i] === '--resume-after-seq' && args[i + 1]) {
          const parsed = parseResumeAfterSeqValue(args[++i]);
          if (parsed !== undefined) {
            resumeAfterSeq = parsed;
          }
          continue;
        }
        if (!customCommandMode && args[i] === '--happy-starting-mode') {
          i++; // consume value, not passed to cursor-agent
          continue;
        }
        if (!customCommandMode && args[i] === '--verbose') {
          verbose = true;
          continue;
        }
        if (args[i] === '--') {
          customCommandMode = true;
        }
        acpArgs.push(args[i]);
      }

      const resolved = resolveAcpAgentConfig(acpArgs);
      const { credentials } = await authAndSetupMachineIfNeeded();

      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        const daemonProcess = spawnHappyCLI(['daemon', 'start-sync'], {
          detached: true,
          stdio: 'ignore',
          env: process.env
        });
        daemonProcess.unref();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runAcp({
        credentials,
        startedBy,
        verbose,
        resumeSessionTag,
        resumeAfterSeq,
        agentName: resolved.agentName,
        command: resolved.command,
        args: resolved.args,
      });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'happy-agent') {
    try {
      const { runHappyAgent } = await import('@/happy-agent/runHappyAgent');
      let startedBy: 'daemon' | 'terminal' | undefined = undefined;
      let verbose = false;
      let resumeSessionTag: string | undefined = undefined;
      let resumeAfterSeq: number | undefined = undefined;
      const noSandboxFlag = extractNoSandboxFlag(args.slice(1));
      const parsedSandbox = extractSandboxConfigFlag(noSandboxFlag.args);
      const sandboxOverride = parsedSandbox.sandboxConfig;
      const noSandbox = noSandboxFlag.noSandbox;
      const rest = parsedSandbox.args;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--started-by') {
          startedBy = rest[++i] as 'daemon' | 'terminal';
          continue;
        }
        if (rest[i] === '--resume-session-tag' && rest[i + 1]) {
          resumeSessionTag = rest[++i];
          continue;
        }
        if (rest[i] === '--resume-after-seq' && rest[i + 1]) {
          const parsed = parseResumeAfterSeqValue(rest[++i]);
          if (parsed !== undefined) {
            resumeAfterSeq = parsed;
          }
          continue;
        }
        if (rest[i] === '--happy-starting-mode') {
          i++;
          continue;
        }
        if (rest[i] === '--verbose') {
          verbose = true;
          continue;
        }
      }

      const { credentials } = await authAndSetupMachineIfNeeded();

      logger.debug('Ensuring Happy background service is running & matches our version...');
      if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
        logger.debug('Starting Happy background service...');
        const daemonProcess = spawnHappyCLI(['daemon', 'start-sync'], {
          detached: true,
          stdio: 'ignore',
          env: process.env
        });
        daemonProcess.unref();
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await runHappyAgent({
        credentials,
        startedBy,
        verbose,
        resumeSessionTag,
        resumeAfterSeq,
        sandboxOverride,
        noSandbox,
      });
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'logout') {
    // Keep for backward compatibility - redirect to auth logout
    console.log(chalk.yellow('Note: "happy logout" is deprecated. Use "happy auth logout" instead.\n'));
    try {
      await handleAuthCommand(['logout']);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'notify') {
    // Handle notification command
    try {
      await handleNotifyCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'daemon') {
    // Show daemon management help
    const daemonSubcommand = args[1]

    if (daemonSubcommand === 'list') {
      try {
        const { listDaemonSessions } = await import('./daemon/controlClient')
        let sessions = await listDaemonSessions()
        const restartableOnly = args[2] === '--restartable'
        if (restartableOnly) {
          sessions = sessions.filter((s: { directory?: string }) => !!s.directory)
        }

        if (sessions.length === 0) {
          console.log(restartableOnly
            ? 'No sessions safe to restart (none have path). Run "happy daemon list" to see all.'
            : 'No sessions this daemon is aware of.')
        } else {
          const now = Date.now()
          console.log(restartableOnly ? 'Sessions safe to restart (have path):' : `Sessions (from daemon):`)
          for (const s of sessions) {
            const age = s.lastHeartbeat ? Math.round((now - s.lastHeartbeat) / 1000) : null
            const aliveStr = s.isAlive ? '✓ alive' : '✗ stopped'
            const heartbeatStr = age != null ? `last heartbeat ${age}s ago` : 'no heartbeat yet'
            const sessionTagPreview = typeof s.sessionTag === 'string' && s.sessionTag.length > 0
              ? s.sessionTag.slice(0, 8)
              : '?'
            const path = s.directory ?? '?'
            if (restartableOnly) {
              console.log(`  ${aliveStr}  ${s.happySessionId}  PID ${s.pid}  tag ${sessionTagPreview}  (${heartbeatStr})`)
              console.log(`    path: ${path}`)
            } else {
              console.log(`  ${aliveStr}  ${s.happySessionId}  PID ${s.pid}  ${s.agent ?? '?'}  ${path}  tag ${sessionTagPreview}  (${heartbeatStr})`)
              if (!s.isAlive && s.exitReason) {
                console.log(`    exit: ${s.exitReason}`)
              }
            }
          }
        }
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'stop-session') {
      const sessionId = args[2]
      if (!sessionId) {
        console.error('Session ID required')
        process.exit(1)
      }

      try {
        const success = await stopDaemonSession(sessionId)
        console.log(success ? 'Session stopped' : 'Failed to stop session')
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'restart-session') {
      const sessionId = args[2];
      if (!sessionId) {
        console.error('Usage: happy daemon restart-session <sessionId>')
        process.exit(1)
      }

      try {
        const { restartDaemonSession, spawnDaemonSession } = await import('./daemon/controlClient');
        let result = await restartDaemonSession(sessionId, { accepted: true });
        if (result.success) {
          if (result.accepted) {
            console.log(
              `Session restart accepted`
              + `${result.generation !== undefined ? ` (generation ${result.generation})` : ''}`
              + `${result.phase ? ` — ${result.phase}` : ''}`,
            );
            if (result.stage || result.reason) {
              console.log(`Status: ${[result.stage, result.reason].filter(Boolean).join(' / ')}`);
            }
            return;
          }
          console.log(`Session restarted successfully`);
          if (result.newSessionId && result.newSessionId !== sessionId) {
            console.log(`New session ID: ${result.newSessionId}`);
          } else if (result.newSessionId) {
            console.log(`Session ID: ${result.newSessionId}`);
          }
          return;
        }
        const notFound =
          (result.error ?? '').toLowerCase().includes('not found') ||
          (result.error ?? '').includes('Session directory unknown') ||
          (result.error ?? '').includes('Session tag unknown');
        if (notFound) {
          const { readCredentials } = await import('./persistence');
          const credentials = await readCredentials();
          if (credentials) {
            const { listServerSessions } = await import('./api/listServerSessions');
            const serverSessions = await listServerSessions(credentials);
            const one = serverSessions.find((s) => s.id === sessionId);
            if (one?.path) {
              if (!one.tagReliable || !one.tag) {
                console.error('无法可靠确定该会话的 tag，拒绝自动重启以免接错会话。');
                console.error('Cannot reliably determine this session’s tag (ambiguous or missing); refusing to auto-restart.');
                console.error('请在 daemon 在线时重启该会话，让 daemon 使用其精确的内存映射。');
                process.exit(1);
              }
              const spawnResult = await spawnDaemonSession({
                directory: one.path,
                agent: (one.flavor === 'cursor' ? 'cursor' : one.flavor === 'claude' ? 'claude' : one.flavor === 'gemini' ? 'gemini' : 'cursor') as 'cursor' | 'claude' | 'gemini' | 'codex',
                resumeSessionTag: one.tag
              });
              if (spawnResult.success) {
                console.log(`Session restarted from server list (spawned in ${one.path})`);
                if (spawnResult.sessionId) console.log(`New session ID: ${spawnResult.sessionId}`);
                return;
              }
              result = { success: false, error: spawnResult.error ?? result.error };
            } else if (one) {
              result = {
                success: false,
                error: 'Session found on server, but its workspace path is unavailable to this client (metadata not decryptable).'
              };
            }
          }
        }
        console.error(`Failed to restart session: ${result.error ?? 'unknown error'}`);
        process.exit(1);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(`Failed to restart session: ${errorMessage}`);
        process.exit(1);
      }
      return

    } else if (daemonSubcommand === 'archive-session') {
      const sessionId = args[2];
      if (!sessionId) {
        console.error('Usage: happy daemon archive-session <sessionId>')
        process.exit(1)
      }
      try {
        const { archiveDaemonSession } = await import('./daemon/controlClient');
        const success = await archiveDaemonSession(sessionId);
        console.log(success ? `Session ${sessionId} archived.` : `Session ${sessionId} not found in stopped list.`)
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'send-a2a') {
      const sessionId = args[2]
      const text = args.slice(3).join(' ').trim()
      if (!sessionId || !text) {
        console.error('Usage: happy daemon send-a2a <sessionId> <message...>')
        process.exit(1)
      }

      try {
        const result = await sendA2aMessage(sessionId, text)
        if (!result.success) {
          console.error(`Failed to send A2A message: ${result.error ?? 'unknown error'}`)
          process.exit(1)
        }
        console.log(`A2A message sent to ${sessionId}`)
        if (result.transport) console.log(`Transport: ${result.transport}`)
        if (result.messageId) console.log(`Message ID: ${result.messageId}`)
        if (result.seq !== undefined) console.log(`Seq: ${result.seq}`)
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        console.error(`Failed to send A2A message: ${errorMessage}`)
        process.exit(1)
      }
      return

    } else if (daemonSubcommand === 'start') {
      // Spawn detached daemon process
      const child = spawnHappyCLI(['daemon', 'start-sync'], {
        detached: true,
        stdio: 'ignore',
        env: process.env
      });
      child.unref();

      // Wait for daemon to write state file (up to 5 seconds)
      let started = false;
      for (let i = 0; i < 50; i++) {
        if (await checkIfDaemonRunningAndCleanupStaleState()) {
          started = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      if (started) {
        console.log('Daemon started successfully');
      } else {
        console.error('Failed to start daemon');
        process.exit(1);
      }
      process.exit(0);
    } else if (daemonSubcommand === 'start-sync') {
      await startDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'sidecar-install') {
      console.log(`Installed: ${installSidecar()}`)
      process.exit(0)
    } else if (daemonSubcommand === 'sidecar-uninstall') {
      uninstallSidecar()
      console.log('Happy Sidecar removed')
      process.exit(0)
    } else if (daemonSubcommand === 'sidecar') {
      // The LaunchAgent's entry point: runs inside the user's desktop session, dials the daemon.
      await runSidecar()
      process.exit(0)
    } else if (daemonSubcommand === 'stop') {
      await stopDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'status') {
      // Show daemon-specific doctor output
      await runDoctorCommand('daemon')
      process.exit(0)
    } else if (daemonSubcommand === 'logs') {
      // Simply print the path to the latest daemon log file
      const latest = await getLatestDaemonLog()
      if (!latest) {
        console.log('No daemon logs found')
      } else {
        console.log(latest.path)
      }
      process.exit(0)
    } else if (daemonSubcommand === 'install') {
      const persistAcrossLogout = args.includes('--persist-across-logout');
      try {
        await install({ persistAcrossLogout })
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
        process.exit(1)
      }
    } else if (daemonSubcommand === 'uninstall') {
      try {
        await uninstall()
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
        process.exit(1)
      }
    } else {
      console.log(`
${chalk.bold('happy daemon')} - Daemon management

${chalk.bold('Usage:')}
  happy daemon start              Start the daemon (detached)
  happy daemon stop               Stop the daemon (sessions stay alive)
  happy daemon status             Show daemon status
  happy daemon list               List sessions (alive + stopped, until archived)
  happy daemon restart-session    Restart a hung/dead session (resumes same chat)
  happy daemon archive-session    Remove a stopped session from the list
  happy daemon send-a2a           Send an A2A user message to a session
  happy daemon install            Install daemon (Linux: best-effort linger for logout survival)
  happy daemon uninstall          Remove installed daemon service

  happy daemon install --persist-across-logout
                                  macOS: LaunchDaemon if sudo, else LaunchAgent + hint
                                  Linux: same as install (linger is always best-effort)

  If you want to kill all happy related processes run 
  ${chalk.cyan('happy doctor clean')}

${chalk.bold('Note:')} The daemon runs in the background and manages Claude sessions.

${chalk.bold('To clean up runaway processes:')} Use ${chalk.cyan('happy doctor clean')}
`)
    }
    return;
  } else if (subcommand === 'services') {
    try {
      await handleServicesCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
      if (process.env.DEBUG) console.error(error);
      process.exit(1);
    }
    return;
  } else if (subcommand === 'cli-proxy') {
    await handleCliProxyCommand(args.slice(1));
    return;
  } else if (subcommand === 'bridge') {
    const bridgeSubcommand = args[1];
    const { readBridgeState, waitForBridgeState, stopBridge, bridgeStatus, bridgePeers, bridgeMessages } = await import('./bridge/control');

    if (bridgeSubcommand === 'start') {
      const existing = readBridgeState();
      if (existing) {
        console.log(`Bridge already running (pid ${existing.pid}, port ${existing.port})`);
        process.exit(0);
      }
      const child = spawnHappyCLI(['bridge', 'start-sync'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();

      const state = await waitForBridgeState();
      if (!state) {
        console.error('Failed to start bridge');
        process.exit(1);
      }
      console.log(`Bridge started (pid ${state.pid}, port ${state.port})`);
      process.exit(0);
    } else if (bridgeSubcommand === 'start-sync') {
      const { runBridge } = await import('./bridge/start');
      try {
        await runBridge();
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
        process.exit(1);
      }
      process.exit(0);
    } else if (bridgeSubcommand === 'stop') {
      const services = (await import('./services/control')).readServicesState();
      const bridge = readBridgeState();
      if (services && bridge && services.pid === bridge.pid) {
        console.error('Bridge is hosted by happy services; use "happy services restart" or "happy services stop" instead.');
        process.exit(1);
      }
      const result = await stopBridge();
      if (!result.stopped) {
        console.error(result.error ?? 'Failed to stop bridge');
        process.exit(1);
      }
      console.log('Bridge stopped');
      process.exit(0);
    } else if (bridgeSubcommand === 'status') {
      const state = readBridgeState();
      if (!state) {
        console.log('Bridge is not running');
        process.exit(1);
      }
      try {
        const status = await bridgeStatus(state);
        const uptime = Math.max(0, Math.round((Date.now() - status.startedAt) / 1000));
        console.log(`Bridge running (pid ${status.pid}, port ${status.port}, version ${status.version}, up ${uptime}s)`);
        console.log(`Peers: ${status.peers.length}`);
        for (const peer of status.peers) {
          const thread = peer.threadId ? ` thread=${peer.threadId}` : '';
          const directory = peer.directory ? ` ${peer.directory}` : '';
          console.log(`  ${peer.alive ? '●' : '○'} ${peer.agent.padEnd(6)} ${peer.peerId} pid=${peer.pid}${thread}${directory}`);
        }
        console.log(`Messages: ${status.messages}`);
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
        process.exit(1);
      }
      process.exit(0);
    } else if (bridgeSubcommand === 'peers') {
      const state = readBridgeState();
      if (!state) {
        console.error('Bridge is not running');
        process.exit(1);
      }
      try {
        const { peers } = await bridgePeers(state);
        if (peers.length === 0) {
          console.log('No peers attached');
        }
        for (const peer of peers) {
          const thread = peer.threadId ? ` thread=${peer.threadId}` : '';
          const directory = peer.directory ? ` ${peer.directory}` : '';
          console.log(`${peer.agent.padEnd(6)} ${peer.peerId}${thread}${directory}`);
        }
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
        process.exit(1);
      }
      process.exit(0);
    } else if (bridgeSubcommand === 'messages') {
      const parsedLimit = Number.parseInt(args[2] ?? '50', 10);
      const state = readBridgeState();
      if (!state) {
        console.error('Bridge is not running');
        process.exit(1);
      }
      try {
        const { messages } = await bridgeMessages(state, Number.isFinite(parsedLimit) ? parsedLimit : 50);
        if (messages.length === 0) {
          console.log('No messages');
        }
        for (const message of messages) {
          const when = new Date(message.createdAt).toISOString();
          const reply = message.replyTo ? ` reply_to=${message.replyTo}` : '';
          const text = message.text.replace(/\s+/g, ' ').slice(0, 80);
          console.log(`${when} ${message.status.padEnd(8)} ${message.msgId} ${message.fromAgent}(${message.fromPeerId})→${message.toAgent}(${message.toPeerId})${reply}  ${text}`);
        }
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
        process.exit(1);
      }
      process.exit(0);
    } else {
      console.log(`
${chalk.bold('happy bridge')} - session message bus

${chalk.bold('Usage:')}
  happy bridge start                  Start the bridge (detached)
  happy bridge stop                   Stop the bridge
  happy bridge status                 Show attached peers and message count
  happy bridge peers                  List the sessions attached to the bus
  happy bridge messages [limit]       Show recent cross-session messages
`)
    }
    return;
  } else {

    // If the first argument is claude, remove it
    if (args.length > 0 && args[0] === 'claude') {
      args.shift()
    }

    // Parse command line arguments for main command
    const options: StartOptions = {}
    let showHelp = false
    let showVersion = false
    let chromeOverride: boolean | undefined = undefined  // Track explicit --chrome or --no-chrome
    const unknownArgs: string[] = [] // Collect unknown args to pass through to claude
    let resumeSessionTag: string | undefined = undefined
    let resumeAfterSeq: number | undefined = undefined
    const parsedSandboxFlag = extractNoSandboxFlag(args)
    options.noSandbox = parsedSandboxFlag.noSandbox
    args.length = 0
    args.push(...parsedSandboxFlag.args)

    // Parse per-session sandbox override (from daemon spawn)
    const parsedSandboxConfig = extractSandboxConfigFlag(args)
    options.sandboxOverride = parsedSandboxConfig.sandboxConfig
    args.length = 0
    args.push(...parsedSandboxConfig.args)

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]

      if (arg === '-h' || arg === '--help') {
        showHelp = true
        // Also pass through to claude
        unknownArgs.push(arg)
      } else if (arg === '-v' || arg === '--version') {
        showVersion = true
        // Also pass through to claude (will show after our version)
        unknownArgs.push(arg)
      } else if (arg === '--happy-starting-mode') {
        options.startingMode = z.enum(['local', 'remote']).parse(args[++i])
      } else if (arg === '--yolo') {
        // Shortcut for --dangerously-skip-permissions
        unknownArgs.push('--dangerously-skip-permissions')
      } else if (arg === '--started-by') {
        options.startedBy = args[++i] as 'daemon' | 'terminal'
      } else if (arg === '--resume-session-tag' && args[i + 1]) {
        resumeSessionTag = args[++i]
      } else if (arg === '--resume-after-seq' && args[i + 1]) {
        const parsed = parseResumeAfterSeqValue(args[++i])
        if (parsed !== undefined) {
          resumeAfterSeq = parsed
        }
      } else if (arg === '--js-runtime') {
        const runtime = args[++i]
        if (runtime !== 'node' && runtime !== 'bun') {
          console.error(chalk.red(`Invalid --js-runtime value: ${runtime}. Must be 'node' or 'bun'`))
          process.exit(1)
        }
        options.jsRuntime = runtime
      } else if (arg === '--claude-env') {
        // Parse KEY=VALUE environment variable to pass to Claude
        const envArg = args[++i]
        if (envArg && envArg.includes('=')) {
          const eqIndex = envArg.indexOf('=')
          const key = envArg.substring(0, eqIndex)
          const value = envArg.substring(eqIndex + 1)
          options.claudeEnvVars = options.claudeEnvVars || {}
          options.claudeEnvVars[key] = value
        } else {
          console.error(chalk.red(`Invalid --claude-env format: ${envArg}. Expected KEY=VALUE`))
          process.exit(1)
        }
      } else if (arg === '--chrome') {
        chromeOverride = true
        // We'll add --chrome to claudeArgs after resolving settings default
      } else if (arg === '--no-chrome') {
        chromeOverride = false
        // Happy-specific flag to disable chrome even if default is on
      } else if (arg === '--settings') {
        // Intercept --settings flag - Happy uses this internally for session hooks
        const settingsValue = args[++i] // consume the value
        console.warn(chalk.yellow(`⚠️  Warning: --settings is used internally by Happy for session tracking.`))
        console.warn(chalk.yellow(`   Your settings file "${settingsValue}" will be ignored.`))
        console.warn(chalk.yellow(`   To configure Claude, edit ~/.claude/settings.json instead.`))
        // Don't pass through to claudeArgs
      } else {
        // Pass unknown arguments through to claude
        unknownArgs.push(arg)
        // Check if this arg expects a value (simplified check for common patterns)
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          unknownArgs.push(args[++i])
        }
      }
    }
    options.resumeSessionTag = resumeSessionTag
    options.resumeAfterSeq = resumeAfterSeq

    // Add unknown args to claudeArgs
    if (unknownArgs.length > 0) {
      options.claudeArgs = [...(options.claudeArgs || []), ...unknownArgs]
    }

    // Resolve Chrome mode: explicit flag > settings > false
    const settings = await readSettings()
    const chromeEnabled = chromeOverride ?? settings.chromeMode ?? false
    if (chromeEnabled) {
      options.claudeArgs = [...(options.claudeArgs || []), '--chrome']
    }

    // Show help
    if (showHelp) {
      console.log(`
${chalk.bold('happy')} - Claude Code On the Go

${chalk.bold('Usage:')}
  happy [options]         Start Claude with mobile control
  happy auth              Manage authentication
  happy codex             Start Codex mode
  happy cursor            Start Cursor Agent mode
  happy gemini            Start Gemini mode (ACP)
  happy acp               Start a generic ACP-compatible agent
  happy connect           Connect AI vendor API keys
  happy sandbox           Configure and manage OS-level sandboxing
  happy memory            Inspect and debug local project memory
  happy services          Manage local bridge + memory + proxy + SSH agent services
  happy cli-proxy         Deploy and manage the optional CLIProxyAPI machine service
  happy notify            Send push notification
  happy daemon            Manage background service that allows
                            to spawn new sessions away from your computer
  happy doctor            System diagnostics & troubleshooting

${chalk.bold('Examples:')}
  happy                    Start session
  happy --yolo             Start with bypassing permissions
                            happy sugar for --dangerously-skip-permissions
  happy --chrome           Enable Chrome browser access for this session
  happy --no-chrome        Disable Chrome even if default is on
  happy --no-sandbox       Disable Happy sandbox for this session
  happy --js-runtime bun   Use bun instead of node to spawn Claude Code
  happy --claude-env ANTHROPIC_BASE_URL=http://127.0.0.1:3456
                           Use a custom API endpoint (e.g., claude-code-router)
  happy acp gemini         Start Gemini via generic ACP runner
  happy acp agy            Start Antigravity via generic ACP runner
  happy acp grok           Start Grok Build via its ACP runner
  happy acp -- opencode --acp
                           Start a custom ACP command
  happy acp opencode --verbose
                           Print raw ACP backend/envelope events
  happy auth login --force Authenticate
  happy doctor             Run diagnostics

${chalk.bold('Happy supports ALL Claude options!')}
  Use any claude flag with happy as you would with claude. Our favorite:

  happy --resume

${chalk.gray('─'.repeat(60))}
${chalk.bold.cyan('Claude Code Options (from `claude --help`):')}
`)
      
      // Run claude --help and display its output
      // Use execFileSync directly with claude CLI for runtime-agnostic compatibility
      try {
        const claudeHelp = execFileSync(claudeCliPath, ['--help'], { encoding: 'utf8' })
        console.log(claudeHelp)
      } catch (e) {
        console.log(chalk.yellow('Could not retrieve claude help. Make sure claude is installed.'))
      }
      
      process.exit(0)
    }

    // Show version
    if (showVersion) {
      console.log(`happy version: ${BUILD_VERSION}`)
      // Don't exit - continue to pass --version to Claude Code
    }

    // Normal flow - auth and machine setup
    const {
      credentials
    } = await authAndSetupMachineIfNeeded();

    // Always auto-start daemon for simplicity
    logger.debug('Ensuring Happy background service is running & matches our version...');

    if (!(await isDaemonRunningCurrentlyInstalledHappyVersion())) {
      logger.debug('Starting Happy background service...');

      // Use the built binary to spawn daemon
      const daemonProcess = spawnHappyCLI(['daemon', 'start-sync'], {
        detached: true,
        stdio: 'ignore',
        env: process.env
      })
      daemonProcess.unref();

      // Give daemon a moment to write PID & port file
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    // Start the CLI
    try {
      await runClaude(credentials, options);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
  }
})();


/**
 * Handle notification command
 */
async function handleNotifyCommand(args: string[]): Promise<void> {
  let message = ''
  let title = ''
  let showHelp = false

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '-p' && i + 1 < args.length) {
      message = args[++i]
    } else if (arg === '-t' && i + 1 < args.length) {
      title = args[++i]
    } else if (arg === '-h' || arg === '--help') {
      showHelp = true
    } else {
      console.error(chalk.red(`Unknown argument for notify command: ${arg}`))
      process.exit(1)
    }
  }

  if (showHelp) {
    console.log(`
${chalk.bold('happy notify')} - Send notification

${chalk.bold('Usage:')}
  happy notify -p <message> [-t <title>]    Send notification with custom message and optional title
  happy notify -h, --help                   Show this help

${chalk.bold('Options:')}
  -p <message>    Notification message (required)
  -t <title>      Notification title (optional, defaults to "Happy")

${chalk.bold('Examples:')}
  happy notify -p "Deployment complete!"
  happy notify -p "System update complete" -t "Server Status"
  happy notify -t "Alert" -p "Database connection restored"
`)
    return
  }

  if (!message) {
    console.error(chalk.red('Error: Message is required. Use -p "your message" to specify the notification text.'))
    console.log(chalk.gray('Run "happy notify --help" for usage information.'))
    process.exit(1)
  }

  // Load credentials
  let credentials = await readCredentials()
  if (!credentials) {
    console.error(chalk.red('Error: Not authenticated. Please run "happy auth login" first.'))
    process.exit(1)
  }

  console.log(chalk.blue('📱 Sending push notification...'))

  try {
    // Create API client and send push notification
    const api = await ApiClient.create(credentials);

    // Use custom title or default to "Happy"
    const notificationTitle = title || 'Happy'

    // Send the push notification
    api.push().sendToAllDevices(
      notificationTitle,
      message,
      {
        source: 'cli',
        timestamp: Date.now()
      }
    )

    console.log(chalk.green('✓ Push notification sent successfully!'))
    console.log(chalk.gray(`  Title: ${notificationTitle}`))
    console.log(chalk.gray(`  Message: ${message}`))
    console.log(chalk.gray('  Check your mobile device for the notification.'))

    // Give a moment for the async operation to start
    await new Promise(resolve => setTimeout(resolve, 1000))

  } catch (error) {
    console.error(chalk.red('✗ Failed to send push notification'))
    throw error
  }
}
