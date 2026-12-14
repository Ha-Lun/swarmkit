// Reversible "OpenCode is off" switch: $XDG_CONFIG_HOME/swarmkit/opencode-off (default ~/.config/swarmkit/opencode-off).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { configBase } from './auth.ts';

/** Path of the reversible "OpenCode is off" switch file. */
export function opencodeOffPath(): string {
  return path.join(configBase(), 'swarmkit', 'opencode-off');
}

/**
 * True when the opencode-off switch file exists. Read live on every call (never
 * cached) so creating or removing the file takes effect immediately.
 */
export function opencodeOff(): boolean {
  try {
    return existsSync(opencodeOffPath());
  } catch {
    return false;
  }
}
