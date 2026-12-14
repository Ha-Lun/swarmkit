// Reversible "OpenCode is off" switch: live file detection, runtimes cache isolation,
// 409 guards on session start/resume, and StartForm UI helpers.
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { opencodeOff, opencodeOffPath } from '../server/opencodeoff.ts';
import { createRuntimesStatus, handleResumeSession, handleStartSession } from '../server/index.ts';
import { AgentModelFields, optionTitle, resolveAvailableRuntime, setupDesc } from '../src/client/StartForm.tsx';
import type { Runtime, RuntimesResponse, StartSessionBody } from '../src/shared/types.ts';

function postJson(
  port: number,
  reqPath: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('opencodeOff switch helper', () => {
  let cfgDir = '';
  let prevCfg: string | undefined;

  beforeEach(async () => {
    prevCfg = process.env.XDG_CONFIG_HOME;
    cfgDir = await mkdtemp(join(tmpdir(), 'oc-off-helper-'));
    process.env.XDG_CONFIG_HOME = cfgDir;
  });

  afterEach(async () => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    await rm(cfgDir, { recursive: true, force: true });
  });

  it('reads $XDG_CONFIG_HOME/swarmkit/opencode-off live on every call', async () => {
    const offFile = opencodeOffPath();
    expect(offFile).toBe(join(cfgDir, 'swarmkit', 'opencode-off'));
    expect(opencodeOff()).toBe(false);

    await mkdir(join(cfgDir, 'swarmkit'), { recursive: true });
    await writeFile(offFile, '');
    expect(opencodeOff()).toBe(true);

    await rm(offFile);
    expect(opencodeOff()).toBe(false);
  });
});

describe('runtimesStatus cache + live switch', () => {
  let cfgDir = '';
  let prevCfg: string | undefined;

  beforeEach(async () => {
    prevCfg = process.env.XDG_CONFIG_HOME;
    cfgDir = await mkdtemp(join(tmpdir(), 'oc-off-runtimes-'));
    process.env.XDG_CONFIG_HOME = cfgDir;
  });

  afterEach(async () => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    await rm(cfgDir, { recursive: true, force: true });
  });

  it('toggling the switch file flips opencode within the 60 s PATH cache window', async () => {
    let now = 1_000_000;
    const onPath = vi.fn((cmd: string) => cmd === 'opencode' || cmd === 'agy');
    const runtimesStatus = createRuntimesStatus({ onPath, now: () => now });

    expect(runtimesStatus()).toEqual({ claude: true, opencode: true, agy: true });
    expect(onPath).toHaveBeenCalledTimes(2);

    // Within 60 s: create the switch file -> opencode flips off without rescanning PATH.
    now += 5_000;
    const offFile = join(cfgDir, 'swarmkit', 'opencode-off');
    await mkdir(join(cfgDir, 'swarmkit'), { recursive: true });
    await writeFile(offFile, '');
    expect(runtimesStatus()).toEqual({ claude: true, opencode: false, agy: true, opencodeOff: true });
    expect(onPath).toHaveBeenCalledTimes(2);

    // Still within 60 s: remove the switch file -> opencode flips back on immediately.
    now += 5_000;
    await rm(offFile);
    expect(runtimesStatus()).toEqual({ claude: true, opencode: true, agy: true });
    expect(onPath).toHaveBeenCalledTimes(2);
  });

  it('keeps opencode false when missing from PATH even if the switch is off', async () => {
    const runtimesStatus = createRuntimesStatus({ onPath: () => false });
    expect(runtimesStatus()).toEqual({ claude: true, opencode: false, agy: false });

    await mkdir(join(cfgDir, 'swarmkit'), { recursive: true });
    await writeFile(join(cfgDir, 'swarmkit', 'opencode-off'), '');
    expect(runtimesStatus()).toEqual({ claude: true, opencode: false, agy: false, opencodeOff: true });
  });
});

describe('start and resume HTTP guards when opencode is off', () => {
  const homeDir = mkdtempSync(join(homedir(), 'fleet-oc-off-http-'));
  let cfgDir = '';
  let prevCfg: string | undefined;

  afterAll(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    prevCfg = process.env.XDG_CONFIG_HOME;
    cfgDir = await mkdtemp(join(tmpdir(), 'oc-off-http-cfg-'));
    process.env.XDG_CONFIG_HOME = cfgDir;
    await mkdir(join(cfgDir, 'swarmkit'), { recursive: true });
    await writeFile(join(cfgDir, 'swarmkit', 'opencode-off'), '');
  });

  afterEach(async () => {
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    await rm(cfgDir, { recursive: true, force: true });
  });

  it('POST /api/sessions returns 409 { error: "OpenCode is off" } for runtime opencode and starts nothing', async () => {
    const start = vi.fn((_body: StartSessionBody) => 'started-id');
    const triageStart = vi.fn(async (b: StartSessionBody) => b);
    const server = http.createServer((req, res) => {
      void handleStartSession(req, res, { sdk: { start }, triageStart }).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;

      const blocked = await postJson(port, '/api/sessions', {
        prompt: 'hello',
        cwd: homeDir,
        runtime: 'opencode',
      });
      expect(blocked.status).toBe(409);
      expect(blocked.json).toEqual({ error: 'OpenCode is off' });
      expect(start).not.toHaveBeenCalled();
      expect(triageStart).not.toHaveBeenCalled();

      // Claude still starts when opencode is off.
      const claudeRes = await postJson(port, '/api/sessions', {
        prompt: 'hello',
        cwd: homeDir,
        runtime: 'claude',
      });
      expect(claudeRes.status).toBe(201);
      expect(start).toHaveBeenCalledTimes(1);

      // Removing the switch allows opencode starts immediately.
      await rm(join(cfgDir, 'swarmkit', 'opencode-off'));
      const allowed = await postJson(port, '/api/sessions', {
        prompt: 'hello',
        cwd: homeDir,
        runtime: 'opencode',
      });
      expect(allowed.status).toBe(201);
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('POST /api/sessions/:id/resume returns 409 { error: "OpenCode is off" } for an opencode session and resumes nothing', async () => {
    const resume = vi.fn(async () => 'resumed-id');
    const runtimesById: Record<string, Runtime> = {
      'oc-1': 'opencode',
      'cl-1': 'claude',
    };
    const server = http.createServer((req, res) => {
      const m = /^\/api\/sessions\/([^/]+)\/resume$/.exec(req.url ?? '');
      const id = m?.[1] ?? '';
      void handleResumeSession(req, res, id, {
        sdk: {
          runtimeOf: (sid) => runtimesById[sid],
          owns: () => true,
          fileInfo: () => ({ cwd: homeDir }),
          resume,
        },
        watcher: {
          fileInfo: () => undefined,
          get: async () => undefined,
        },
        mergedSessions: () => [],
      }).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;

      const blocked = await postJson(port, '/api/sessions/oc-1/resume', { text: 'continue' });
      expect(blocked.status).toBe(409);
      expect(blocked.json).toEqual({ error: 'OpenCode is off' });
      expect(resume).not.toHaveBeenCalled();

      // Claude sessions still resume when opencode is off.
      const claudeRes = await postJson(port, '/api/sessions/cl-1/resume', { text: 'continue' });
      expect(claudeRes.status).toBe(200);
      expect(resume).toHaveBeenCalledTimes(1);

      // Removing the switch allows resuming the opencode session immediately.
      await rm(join(cfgDir, 'swarmkit', 'opencode-off'));
      const allowed = await postJson(port, '/api/sessions/oc-1/resume', { text: 'continue' });
      expect(allowed.status).toBe(200);
      expect(resume).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('StartForm opencode-off behaviour', () => {
  it('resets unavailable runtime back to claude', () => {
    const off: RuntimesResponse = { claude: true, opencode: false, agy: true, opencodeOff: true };
    expect(resolveAvailableRuntime('opencode', off)).toBe('claude');
    expect(resolveAvailableRuntime('agy', off)).toBe('agy');
    expect(resolveAvailableRuntime('agy', { claude: true, opencode: true, agy: false })).toBe('claude');
    expect(resolveAvailableRuntime('opencode', null)).toBe('opencode');
  });

  it('uses "OpenCode is off" tooltip when opencodeOff is set, otherwise PATH message', () => {
    expect(optionTitle('opencode', false, { claude: true, opencode: false, agy: true, opencodeOff: true })).toBe('OpenCode is off');
    expect(optionTitle('opencode', false, { claude: true, opencode: false, agy: true })).toBe('opencode not found on PATH');
    expect(optionTitle('agy', false, { claude: true, opencode: false, agy: false, opencodeOff: true })).toBe('agy not found on PATH');
  });

  it('drops OpenCode worker mentions from claude and agy descriptions when opencodeOff', () => {
    expect(setupDesc('claude', false)).toContain('OpenCode');
    expect(setupDesc('claude', true)).toBe('Claude lead, Antigravity workers');
    expect(setupDesc('agy', false)).toContain('OpenCode');
    expect(setupDesc('agy', true)).toBe('Antigravity lead (Hydrogen)');
  });

  it('renders AgentModelFields with the off tooltip and derived descriptions', () => {
    const off: RuntimesResponse = { claude: true, opencode: false, agy: true, opencodeOff: true };
    const claudeHtml = renderToStaticMarkup(
      createElement(AgentModelFields, {
        runtime: 'claude',
        availability: off,
        model: '',
        onRuntime: () => undefined,
        onModel: () => undefined,
        modelId: 'm-1',
        layout: 'stack',
      }),
    );
    expect(claudeHtml).toContain('title="OpenCode is off"');
    expect(claudeHtml).not.toContain('opencode not found on PATH');
    expect(claudeHtml).toContain('Claude lead, Antigravity workers');
    expect(claudeHtml).not.toContain('OpenCode + Antigravity workers');

    const agyHtml = renderToStaticMarkup(
      createElement(AgentModelFields, {
        runtime: 'agy',
        availability: off,
        model: '',
        onRuntime: () => undefined,
        onModel: () => undefined,
        modelId: 'm-2',
        layout: 'stack',
      }),
    );
    expect(agyHtml).toContain('Antigravity lead (Hydrogen)');
    expect(agyHtml).not.toContain('OpenCode workers');
  });
});
