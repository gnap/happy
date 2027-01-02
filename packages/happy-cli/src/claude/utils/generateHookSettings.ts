/**
 * Generate temporary settings file with Claude hooks for session tracking
 * 
 * Creates a settings.json file that configures Claude's SessionStart hook
 * to notify our HTTP server when sessions change (new session, resume, compact, etc.)
 */

import { join, resolve } from 'node:path';
import { writeFileSync, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { projectPath } from '@/projectPath';
import { hookRuntimeCommand } from './hookRuntime';

/**
 * Generate a temporary settings file with SessionStart hook configuration
 *
 * @param port - The port where Happy server is listening
 * @param jsRuntime - The runtime this session was told to use, or the one running Happy
 * @returns Path to the generated settings file
 */
export function generateHookSettingsFile(port: number, jsRuntime?: 'node' | 'bun'): string {
    const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks');
    mkdirSync(hooksDir, { recursive: true });

    // Unique filename per process to avoid conflicts
    const filename = `session-hook-${process.pid}.json`;
    const filepath = join(hooksDir, filename);

    // Path to the hook forwarder script
    const forwarderScript = resolve(projectPath(), 'scripts', 'session_hook_forwarder.cjs');
    const hookCommand = `"${hookRuntimeCommand(jsRuntime)}" "${forwarderScript}" ${port}`;

    const settings = {
        /**
         * Happy's remote sessions are commonly driven in bypassPermissions mode, where Claude Code
         * holds peer messages for an approval the App has no prompt for. A2A is a feature the same
         * user asked for, and a peer still cannot escalate permissions, so deliver unconditionally.
         * Project/local `refuse` outranks this value; that is the user saying no.
         */
        crossSessionInbound: 'accept',
        hooks: {
            SessionStart: [
                {
                    matcher: "*",
                    hooks: [
                        {
                            type: "command",
                            command: hookCommand
                        }
                    ]
                }
            ],
            Stop: [
                {
                    matcher: "*",
                    hooks: [
                        {
                            type: "command",
                            command: hookCommand
                        }
                    ]
                }
            ]
        }
    };

    writeFileSync(filepath, JSON.stringify(settings, null, 2));
    logger.debug(`[generateHookSettings] Created hook settings file: ${filepath}`);

    return filepath;
}

/**
 * Clean up the temporary hook settings file
 * 
 * @param filepath - Path to the settings file to remove
 */
export function cleanupHookSettingsFile(filepath: string): void {
    try {
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[generateHookSettings] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[generateHookSettings] Failed to cleanup hook settings file: ${error}`);
    }
}

