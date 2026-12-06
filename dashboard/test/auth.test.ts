import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allowedHosts,
  authAttemptKey,
  checkAuth,
  checkOrigin,
  cookieValueFor,
  createRateLimiter,
  crossSiteFetch,
  fleetCookie,
  forwardedHttps,
  hostAllowed,
  isLoopbackPeer,
  loadToken,
  ownerAllows,
  redirectLocation,
  securityHeaders,
  tokenMatches,
} from '../server/auth.ts';

const TOKEN = 'test-token-abc123';
const DERIVED = cookieValueFor(TOKEN);
const HEADER_AUTH = { 'x-fleet-token': TOKEN };

function req(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function peerReq(remoteAddress: string, headers: Record<string, string>): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

function withXdg(dir: string): void {
  process.env.XDG_CONFIG_HOME = dir;
}

/** A temp dashboard dir whose .data we may seed for migration tests. */
function tempHome(): string {
  return mkdtempSync(path.join(tmpdir(), 'fleet-auth-test-'));
}

/** A throwaway $HOME (os.homedir() honours $HOME on Linux) so nothing touches the real ~/.config. */
function fakeHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-auth-home-'));
  process.env.HOME = dir;
  return dir;
}

const savedHome = process.env.HOME;
const savedXdg = process.env.XDG_CONFIG_HOME;
const savedTokenEnv = process.env.FLEET_TOKEN;
const savedFleetHosts = process.env.FLEET_HOSTS;

const restoreEnv = (): void => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  if (savedTokenEnv === undefined) delete process.env.FLEET_TOKEN;
  else process.env.FLEET_TOKEN = savedTokenEnv;
  if (savedFleetHosts === undefined) delete process.env.FLEET_HOSTS;
  else process.env.FLEET_HOSTS = savedFleetHosts;
};

describe('loadToken', () => {
  it('creates $XDG_CONFIG_HOME/swarmkit/token (0600) in a 0700 dir', () => {
    const xdg = mkdtempSync(path.join(tmpdir(), 'fleet-auth-xdg-'));
    const home = tempHome();
    withXdg(xdg);
    delete process.env.FLEET_TOKEN;
    try {
      const { token, file } = loadToken(home);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(file).toBe(path.join(xdg, 'swarmkit', 'token'));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(xdg, 'swarmkit')).mode & 0o777).toBe(0o700);
      // A second load reuses the stored token instead of rotating it.
      expect(loadToken(home)).toEqual({ token, file });
    } finally {
      restoreEnv();
      rmSync(xdg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('defaults to ~/.config/swarmkit/token without XDG_CONFIG_HOME', () => {
    const home = tempHome();
    const fakeHomeDir = fakeHome();
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.FLEET_TOKEN;
    try {
      const { file, token } = loadToken(home);
      expect(file).toBe(path.join(fakeHomeDir, '.config', 'swarmkit', 'token'));
      expect(existsSync(file)).toBe(true);
      expect(token.length).toBeGreaterThanOrEqual(32);
    } finally {
      restoreEnv();
      rmSync(fakeHomeDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('migrates a legacy <dataDir>/.data/token value and deletes the old file', () => {
    const xdg = mkdtempSync(path.join(tmpdir(), 'fleet-auth-xdg-'));
    const home = tempHome();
    const legacyDir = path.join(home, '.data');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(path.join(legacyDir, 'token'), 'legacy-secret-token', { mode: 0o600 });
    withXdg(xdg);
    delete process.env.FLEET_TOKEN;
    try {
      const { token, file } = loadToken(home);
      expect(token).toBe('legacy-secret-token');
      expect(readToken(file)).toBe('legacy-secret-token');
      // The old file is gone after the migration.
      expect(existsSync(path.join(legacyDir, 'token'))).toBe(false);
      // A second load does not resurrect the legacy value.
      writeFileSync(path.join(legacyDir, 'token'), 'someone-recreated-it');
      expect(loadToken(home).token).toBe('legacy-secret-token');
    } finally {
      restoreEnv();
      rmSync(xdg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('migrates the token from claude-fleet to swarmkit and removes the emptied old dir', () => {
    const xdg = mkdtempSync(path.join(tmpdir(), 'fleet-auth-xdg-'));
    const home = tempHome();
    const oldDir = path.join(xdg, 'claude-fleet');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(path.join(oldDir, 'token'), 'old-dir-fake-token', { mode: 0o600 });
    withXdg(xdg);
    delete process.env.FLEET_TOKEN;
    try {
      const { token, file } = loadToken(home);
      expect(token).toBe('old-dir-fake-token');
      expect(file).toBe(path.join(xdg, 'swarmkit', 'token'));
      expect(readToken(file)).toBe('old-dir-fake-token');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(existsSync(oldDir)).toBe(false);
    } finally {
      restoreEnv();
      rmSync(xdg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps the old dir when it still holds other files after the token migration', () => {
    const xdg = mkdtempSync(path.join(tmpdir(), 'fleet-auth-xdg-'));
    const home = tempHome();
    const oldDir = path.join(xdg, 'claude-fleet');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(path.join(oldDir, 'token'), 'old-dir-fake-token');
    writeFileSync(path.join(oldDir, 'other.json'), '[]');
    withXdg(xdg);
    delete process.env.FLEET_TOKEN;
    try {
      expect(loadToken(home).token).toBe('old-dir-fake-token');
      expect(existsSync(path.join(oldDir, 'token'))).toBe(false);
      expect(existsSync(path.join(oldDir, 'other.json'))).toBe(true);
    } finally {
      restoreEnv();
      rmSync(xdg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not migrate when the swarmkit token exists (new wins, old untouched)', () => {
    const xdg = mkdtempSync(path.join(tmpdir(), 'fleet-auth-xdg-'));
    const home = tempHome();
    mkdirSync(path.join(xdg, 'claude-fleet'), { recursive: true });
    mkdirSync(path.join(xdg, 'swarmkit'), { recursive: true });
    writeFileSync(path.join(xdg, 'claude-fleet', 'token'), 'old-dir-fake-token');
    writeFileSync(path.join(xdg, 'swarmkit', 'token'), 'new-dir-fake-token');
    withXdg(xdg);
    delete process.env.FLEET_TOKEN;
    try {
      expect(loadToken(home).token).toBe('new-dir-fake-token');
      expect(readToken(path.join(xdg, 'claude-fleet', 'token'))).toBe('old-dir-fake-token');
    } finally {
      restoreEnv();
      rmSync(xdg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps using the old token and file when the new location cannot be written', () => {
    const xdg = mkdtempSync(path.join(tmpdir(), 'fleet-auth-xdg-'));
    const home = tempHome();
    mkdirSync(path.join(xdg, 'claude-fleet'), { recursive: true });
    writeFileSync(path.join(xdg, 'claude-fleet', 'token'), 'old-dir-fake-token');
    // A regular file where the swarmkit dir should be makes the write fail.
    writeFileSync(path.join(xdg, 'swarmkit'), 'in the way');
    withXdg(xdg);
    delete process.env.FLEET_TOKEN;
    try {
      expect(loadToken(home).token).toBe('old-dir-fake-token');
      expect(readToken(path.join(xdg, 'claude-fleet', 'token'))).toBe('old-dir-fake-token');
    } finally {
      restoreEnv();
      rmSync(xdg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects FLEET_TOKEN shorter than 32 chars and scrubs it from the env', () => {
    const home = tempHome();
    process.env.FLEET_TOKEN = 'too-short';
    try {
      expect(() => loadToken(home)).toThrow(/at least 32 characters/);
      expect(process.env.FLEET_TOKEN).toBeUndefined();
    } finally {
      restoreEnv();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('accepts FLEET_TOKEN of >= 32 chars, deletes it from the env and writes no file', () => {
    const home = tempHome();
    const fakeHomeDir = fakeHome();
    const envToken = 'x'.repeat(32);
    process.env.FLEET_TOKEN = envToken;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const { token, file } = loadToken(home);
      expect(token).toBe(envToken);
      expect(file).toBe('');
      expect(process.env.FLEET_TOKEN).toBeUndefined();
      // Nothing was persisted that a later start could pick up.
      expect(existsSync(tokenFileOf())).toBe(false);
    } finally {
      restoreEnv();
      rmSync(fakeHomeDir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function tokenFileOf(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return path.join(xdg || path.join(homedir(), '.config'), 'swarmkit', 'token');
}

function readToken(file: string): string {
  return readFileSync(file, 'utf8').trim();
}

describe('checkAuth', () => {
  it('accepts the x-fleet-token header (raw token)', () => {
    expect(checkAuth(req(HEADER_AUTH), TOKEN)).toBe('header');
  });

  it('accepts the fleet_token cookie only when it carries the derived HMAC value', () => {
    expect(checkAuth(req({ cookie: `other=1; fleet_token=${DERIVED}` }), TOKEN)).toBe('cookie');
    expect(checkAuth(req({ cookie: `fleet_token=${DERIVED}` }), TOKEN)).toBe('cookie');
    // The raw token inside the cookie is rejected: only the derived value is accepted there.
    expect(checkAuth(req({ cookie: `fleet_token=${TOKEN}` }), TOKEN)).toBe(null);
    expect(checkAuth(req({ cookie: `fleet_token=${TOKEN}` }), TOKEN)).toBe(null);
  });

  it('accepts the ?token value via tokenMatches (raw token, never the derived one)', () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(DERIVED, TOKEN)).toBe(false);
    expect(tokenMatches('', TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });

  it('accepts a matching fleet_token cookie even after a stale one', () => {
    expect(checkAuth(req({ cookie: `fleet_token=stale; fleet_token=${DERIVED}` }), TOKEN)).toBe('cookie');
    expect(checkAuth(req({ cookie: `fleet_token=%E0%A4%A; fleet_token=${DERIVED}` }), TOKEN)).toBe('cookie');
    expect(checkAuth(req({ cookie: 'fleet_token=a; fleet_token=b' }), TOKEN)).toBe(null);
  });

  it('rejects wrong or missing tokens', () => {
    expect(checkAuth(req({ 'x-fleet-token': 'wrong' }), TOKEN)).toBe(null);
    expect(checkAuth(req({ cookie: 'fleet_token=wrong' }), TOKEN)).toBe(null);
    expect(checkAuth(req({}), TOKEN)).toBe(null);
    expect(checkAuth(req({ 'x-fleet-token': `${TOKEN}x` }), TOKEN)).toBe(null);
  });
});

describe('checkOrigin', () => {
  it('allows a missing Origin only when auth came from the header', () => {
    expect(checkOrigin(req(HEADER_AUTH), 'header')).toBe(true);
    expect(checkOrigin(req({ cookie: `fleet_token=${DERIVED}` }), 'cookie')).toBe(false);
  });

  it('allows matching origins regardless of how the request authenticated', () => {
    expect(checkOrigin(req({ origin: 'http://localhost:4317', host: 'localhost:4317' }), 'cookie')).toBe(true);
  });

  it('rejects cross-origin requests', () => {
    expect(checkOrigin(req({ origin: 'http://evil.example', host: 'localhost:4317' }))).toBe(false);
    expect(checkOrigin(req({ origin: 'http://localhost:9999', host: 'localhost:4317' }))).toBe(false);
  });

  it('rejects malformed Origin headers', () => {
    expect(checkOrigin(req({ origin: 'not a url', host: 'localhost:4317' }))).toBe(false);
  });

  it('normalizes host case and explicit default ports', () => {
    expect(checkOrigin(req({ origin: 'https://myhost.ts.net', host: 'MyHost.ts.net:443' }))).toBe(true);
    expect(checkOrigin(req({ origin: 'http://localhost', host: 'localhost:80' }))).toBe(true);
    expect(checkOrigin(req({ origin: 'https://myhost.ts.net', host: 'myhost.ts.net:80' }))).toBe(false);
  });

  it('rejects an http: Origin on a request that came through a local HTTPS proxy', () => {
    expect(checkOrigin(peerReq('127.0.0.1', {
      origin: 'http://myhost.ts.net', host: 'myhost.ts.net', 'x-forwarded-proto': 'https',
    }))).toBe(false);
    expect(checkOrigin(peerReq('127.0.0.1', {
      origin: 'https://myhost.ts.net', host: 'myhost.ts.net', 'x-forwarded-proto': 'https',
    }))).toBe(true);
  });

  it('rejects non-http origins and a missing Host', () => {
    expect(checkOrigin(req({ origin: 'null', host: 'localhost:4317' }))).toBe(false);
    expect(checkOrigin(req({ origin: 'http://localhost:4317' }))).toBe(false);
  });

  it('allows the Host/Origin pair behind tailscale serve (same ts.net host and port)', () => {
    expect(checkOrigin(req({
      origin: 'https://ll-server.tail3e28e1.ts.net:4317',
      host: 'll-server.tail3e28e1.ts.net:4317',
    }))).toBe(true);
  });
});

describe('ownerAllows', () => {
  const owner = 'me@ts.net';
  it('is permissive when FLEET_OWNER is unset', () => {
    expect(ownerAllows(peerReq('10.0.0.9', {}), undefined)).toBe(true);
  });

  it('refuses every non-loopback peer, even one sending the owner login', () => {
    expect(ownerAllows(peerReq('192.168.1.20', { 'tailscale-user-login': owner }), owner)).toBe(false);
    expect(ownerAllows(peerReq('100.64.0.7', {}), owner)).toBe(false);
    expect(ownerAllows(req({ 'tailscale-user-login': owner }), owner)).toBe(false); // no socket
  });

  it('checks a present login from loopback', () => {
    expect(ownerAllows(peerReq('127.0.0.1', { 'tailscale-user-login': owner }), owner)).toBe(true);
    expect(ownerAllows(peerReq('127.0.0.1', { 'tailscale-user-login': 'other@ts.net' }), owner)).toBe(false);
  });

  it('lets a missing login through only for local requests, not proxied ones', () => {
    expect(ownerAllows(peerReq('::1', {}), owner)).toBe(true); // local curl
    // tailscale serve omits the login for tagged devices and Funnel traffic.
    expect(ownerAllows(peerReq('127.0.0.1', { 'x-forwarded-for': '100.64.0.9' }), owner)).toBe(false);
  });
});

describe('crossSiteFetch', () => {
  it('flags cross-site and same-site browser fetches only', () => {
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'cross-site' }))).toBe(true);
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'same-site' }))).toBe(true);
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'none' }))).toBe(false);
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'same-origin' }))).toBe(false);
    expect(crossSiteFetch(req({}))).toBe(false);
    // A user-activated click from another site is allowed; an <img> or script fetch is not.
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-user': '?1' }))).toBe(false);
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }))).toBe(true);
    expect(crossSiteFetch(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }))).toBe(true);
  });
});

describe('isLoopbackPeer', () => {
  it('accepts only literal loopback forms', () => {
    expect(isLoopbackPeer('127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('::1')).toBe(true);
    expect(isLoopbackPeer('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('10.0.0.5')).toBe(false);
    expect(isLoopbackPeer(undefined)).toBe(false);
  });
});

describe('forwardedHttps', () => {
  it('trusts x-forwarded-proto only from loopback, first value only', () => {
    expect(forwardedHttps(peerReq('127.0.0.1', { 'x-forwarded-proto': 'https' }))).toBe(true);
    expect(forwardedHttps(peerReq('127.0.0.1', { 'x-forwarded-proto': 'HTTPS, http' }))).toBe(true);
    expect(forwardedHttps(peerReq('127.0.0.1', { 'x-forwarded-proto': 'http, https' }))).toBe(false);
    expect(forwardedHttps(peerReq('192.168.1.20', { 'x-forwarded-proto': 'https' }))).toBe(false);
    expect(forwardedHttps(peerReq('127.0.0.1', {}))).toBe(false);
  });
});

describe('authAttemptKey', () => {
  it('keys loopback requests by tailscale login and others by address', () => {
    expect(authAttemptKey(peerReq('127.0.0.1', { 'tailscale-user-login': 'a@ts.net' }))).toBe('ts:a@ts.net');
    expect(authAttemptKey(peerReq('127.0.0.1', {}))).toBe('ip:127.0.0.1');
    // A non-loopback client can't pick its own bucket by sending the header.
    expect(authAttemptKey(peerReq('10.0.0.9', { 'tailscale-user-login': 'x@ts.net' }))).toBe('ip:10.0.0.9');
  });
});

describe('createRateLimiter', () => {
  it('allows the limit and rejects the next attempt within the window', () => {
    let now = 0;
    const limiter = createRateLimiter(3, 60_000, () => now);
    expect(limiter('a')).toBe(true);
    expect(limiter('a')).toBe(true);
    expect(limiter('a')).toBe(true);
    expect(limiter('a')).toBe(false);
    expect(limiter('b')).toBe(true); // per key
  });

  it('resets after the window', () => {
    let now = 0;
    const limiter = createRateLimiter(1, 60_000, () => now);
    expect(limiter('a')).toBe(true);
    expect(limiter('a')).toBe(false);
    now = 60_000;
    expect(limiter('a')).toBe(true);
  });
});

describe('host allowlist', () => {
  it('builds the default list from the port', () => {
    delete process.env.FLEET_HOSTS;
    expect(allowedHosts(4317)).toEqual([
      '127.0.0.1:4317',
      'localhost:4317',
      'll-server.tail3e28e1.ts.net:4317',
    ]);
  });

  it('honours a FLEET_HOSTS override', () => {
    process.env.FLEET_HOSTS = '127.0.0.1:4317, myhost.ts.net:4317 ';
    try {
      expect(allowedHosts(4317)).toEqual(['127.0.0.1:4317', 'myhost.ts.net:4317']);
    } finally {
      restoreEnv();
    }
  });

  it('matches case-insensitively and rejects unknown or missing hosts', () => {
    const list = allowedHosts(4317);
    expect(hostAllowed('LocalHost:4317', list)).toBe(true);
    expect(hostAllowed('ll-server.tail3e28e1.ts.net:4317', list)).toBe(true);
    expect(hostAllowed('evil.example:4317', list)).toBe(false);
    expect(hostAllowed('127.0.0.1:9999', list)).toBe(false);
    expect(hostAllowed(undefined, list)).toBe(false);
  });
});

describe('securityHeaders', () => {
  it('sends the frame/sniff/referrer headers on every response', () => {
    for (const dev of [true, false]) {
      const headers = securityHeaders(dev);
      expect(headers['X-Frame-Options']).toBe('DENY');
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
      expect(headers['Referrer-Policy']).toBe('no-referrer');
    }
  });

  it('omits the CSP in development (Vite injects inline scripts) and sends it in production', () => {
    expect(securityHeaders(true)['Content-Security-Policy']).toBeUndefined();
    const csp = securityHeaders(false)['Content-Security-Policy']!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    // Pasted-image thumbnails and the canvas re-encode load blob: object URLs.
    expect(csp).toContain("img-src 'self' data: blob:");
  });
});

describe('redirectLocation', () => {
  it('keeps the path (same shape) plus the remaining query, without the token', () => {
    expect(redirectLocation('/', '')).toBe('/');
    expect(redirectLocation('/', 'x=1')).toBe('/?x=1');
    expect(redirectLocation('/foo/bar', '')).toBe('/foo/bar');
    expect(redirectLocation('/foo/bar', 'kept=1&more=2')).toBe('/foo/bar?kept=1&more=2');
    expect(redirectLocation('/deep//nested/', '')).toBe('/deep//nested/'); // spec strips only the LEADING slashes
  });
});

describe('fleetCookie', () => {
  it('marks the cookie HttpOnly, SameSite=Strict and optionally Secure', () => {
    expect(fleetCookie(DERIVED, false)).toBe(`fleet_token=${DERIVED}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
    expect(fleetCookie(DERIVED, true)).toBe(`fleet_token=${DERIVED}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000; Secure`);
  });
});
