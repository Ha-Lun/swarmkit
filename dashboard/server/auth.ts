// Token storage (XDG config), auth checks (header token, derived cookie), CSRF/Origin
// guard, owner check, host allowlist, security headers and other small pure HTTP helpers.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { viaProxy } from './hookauth.ts';
import type { IncomingMessage } from 'node:http';

export interface TokenResult {
  token: string;
  /** File the token is stored in; '' when it came from FLEET_TOKEN. */
  file: string;
}

export function configBase(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg && path.isAbsolute(xdg) ? path.resolve(xdg) : path.join(os.homedir(), '.config');
}

/** Token file location: $XDG_CONFIG_HOME/swarmkit/token, default ~/.config/swarmkit/token. */
export function tokenFilePath(): string {
  return path.join(configBase(), 'swarmkit', 'token');
}

/**
 * Loads the fleet token from FLEET_TOKEN (must be >= 32 chars; removed from the
 * environment after reading), the XDG token file, the pre-rename
 * $XDG_CONFIG_HOME/claude-fleet/token or the legacy <dataDir>/.data/token (either one is
 * migrated to the XDG file and the old file deleted; a failed write keeps the old file),
 * creating a fresh token otherwise (dir 0700, file 0600).
 */
export function loadToken(dataDir: string): TokenResult {
  const fromEnv = process.env.FLEET_TOKEN;
  if (fromEnv) {
    delete process.env.FLEET_TOKEN;
    if (fromEnv.length < 32) {
      throw new Error(`FLEET_TOKEN must be at least 32 characters (got ${fromEnv.length})`);
    }
    return { token: fromEnv, file: '' };
  }
  const file = tokenFilePath();
  let token = readTokenIfPresent(file);
  if (!token) {
    const oldFile = path.join(configBase(), 'claude-fleet', 'token');
    const old = readTokenIfPresent(oldFile);
    if (old) {
      // Never leave without the existing token: a failed write keeps the old file in use.
      token = old;
      try {
        writeTokenFile(file, old);
        rmSync(oldFile);
        try {
          rmdirSync(path.dirname(oldFile)); // only succeeds when empty
        } catch {
          // Other files remain in the old dir; leave it.
        }
      } catch (err) {
        console.error('Could not migrate the dashboard token to the swarmkit config dir:', err);
      }
    }
  }
  if (!token) {
    const legacyFile = path.join(dataDir, '.data', 'token');
    const legacy = readTokenIfPresent(legacyFile);
    if (legacy) {
      try {
        writeTokenFile(file, legacy);
        rmSync(legacyFile);
        token = legacy;
      } catch (err) {
        console.error('Could not migrate the legacy dashboard token:', err);
      }
    }
  }
  if (!token) {
    token = randomBytes(32).toString('base64url');
    try {
      writeTokenFile(file, token);
    } catch (err) {
      console.error('Could not persist the dashboard token:', err);
    }
  }
  return { token, file };
}

function readTokenIfPresent(file: string): string | undefined {
  try {
    const value = readFileSync(file, 'utf8').trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function writeTokenFile(file: string, token: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
}

/** HMAC-SHA256(token, 'fleet-cookie-v1') in base64url: the only value accepted in the fleet_token cookie. */
export function cookieValueFor(token: string): string {
  return createHmac('sha256', token).update('fleet-cookie-v1').digest('base64url');
}

/** Length-checked timing-safe token comparison; both values are treated as UTF-8. */
export function tokenMatches(provided: string | undefined, token: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Every fleet_token cookie value: a stale one for another port must not shadow the valid one. */
function cookieTokens(req: IncomingMessage): string[] {
  const raw = req.headers.cookie;
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== 'fleet_token') continue;
    try {
      const value = decodeURIComponent(part.slice(eq + 1).trim());
      if (value) out.push(value);
    } catch {
      // A malformed value is skipped; another fleet_token cookie may still match.
    }
  }
  return out;
}

/**
 * How the request authenticated: 'header' (x-fleet-token with the raw token),
 * 'cookie' (fleet_token with the derived HMAC value), or null. The raw token is
 * never accepted as a cookie value and the derived value is never accepted as a
 * header or ?token= value.
 */
export function checkAuth(req: IncomingMessage, token: string): 'header' | 'cookie' | null {
  const header = req.headers['x-fleet-token'];
  if (typeof header === 'string' && tokenMatches(header, token)) return 'header';
  const derived = cookieValueFor(token);
  if (cookieTokens(req).some(c => tokenMatches(c, derived))) return 'cookie';
  return null;
}

/** True only for the literal loopback peer forms; unlike hookauth.isLoopback, never the bound HOST. */
export function isLoopbackPeer(addr: string | undefined): boolean {
  const norm = (addr ?? '').toLowerCase();
  return norm === '127.0.0.1' || norm === '::1' || norm === '::ffff:127.0.0.1';
}

/**
 * True when the request reached a local HTTPS proxy (tailscale serve): X-Forwarded-Proto
 * is trusted only from a loopback peer, and only its first value counts.
 */
export function forwardedHttps(req: IncomingMessage): boolean {
  if (!isLoopbackPeer(req.socket?.remoteAddress)) return false;
  const raw = req.headers['x-forwarded-proto'];
  const first = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}

/**
 * CSRF guard for state-changing requests (POST/DELETE). A request without an
 * Origin header (curl, tests) is accepted only when it authenticated with the
 * x-fleet-token header — not with the cookie. With an Origin present, its host
 * and effective port must equal the request's Host header (case-insensitive,
 * default ports normalized); an http: Origin is rejected on a request that came
 * in over a local HTTPS proxy.
 */
export function checkOrigin(req: IncomingMessage, via: 'header' | 'cookie' | null = 'header'): boolean {
  const origin = req.headers.origin;
  if (!origin) return via === 'header';
  const host = req.headers.host;
  if (typeof host !== 'string' || host.length === 0) return false;
  try {
    const o = new URL(origin);
    if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
    if (o.protocol === 'http:' && forwardedHttps(req)) return false;
    // Parse Host with the Origin's scheme so an explicit default port (:443/:80) normalizes away.
    return new URL(`${o.protocol}//${host}`).host === o.host;
  } catch {
    return false;
  }
}

/**
 * When FLEET_OWNER is set, only a loopback peer (tailscale serve, local curl) may pass:
 * a direct LAN/tailnet request to a 0.0.0.0 bind could spoof tailscale-user-login.
 * A present login must match the owner. A missing one passes only for a request that
 * did not come through the proxy (local curl); serve omits the login for tagged devices
 * and Funnel traffic, and those are refused.
 */
export function ownerAllows(req: IncomingMessage, owner: string | undefined): boolean {
  if (!owner) return true;
  if (!isLoopbackPeer(req.socket?.remoteAddress)) return false;
  const login = req.headers['tailscale-user-login'];
  if (typeof login === 'string' && login.length > 0) return tokenMatches(login, owner);
  return !viaProxy(req);
}

/**
 * True for a ?token= request a browser made on behalf of another site (an <img> or link
 * on a page the owner visits): it must not burn the owner's login attempts.
 * A typed URL or bookmark sends Sec-Fetch-Site: none; older clients send nothing.
 */
export function crossSiteFetch(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== 'cross-site' && site !== 'same-site') return false;
  // A real click on a link (webmail, chat) is a user-activated navigation: let it through.
  // A page can't fake that, so each attempt still costs the attacker a click.
  return !(req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-user'] === '?1');
}

/**
 * Rate-limit bucket for token guesses. Behind tailscale serve every peer is 127.0.0.1,
 * so a loopback request is keyed by its Tailscale login (set by the proxy) instead;
 * from any other peer the header is client-controlled and the address is used.
 */
export function authAttemptKey(req: IncomingMessage): string {
  const peer = req.socket?.remoteAddress ?? 'unknown';
  const login = req.headers['tailscale-user-login'];
  if (isLoopbackPeer(peer) && typeof login === 'string' && login.length > 0) return `ts:${login}`;
  return `ip:${peer}`;
}

/** Fixed-window rate limiter: `limit` attempts per key per window (POST /api/auth, ?token=). */
export function createRateLimiter(
  limit: number,
  windowMs: number,
  now: () => number = Date.now,
): (key: string) => boolean {
  const entries = new Map<string, { first: number; count: number }>();
  return key => {
    const current = now();
    const entry = entries.get(key);
    if (!entry || current - entry.first >= windowMs) {
      if (entries.size > 4096) {
        for (const [k, v] of entries) {
          if (current - v.first >= windowMs) entries.delete(k);
        }
      }
      entries.set(key, { first: current, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

/** Host allowlist: FLEET_HOSTS (comma separated host:port) or the default list for a port. */
export function allowedHosts(port: number, fleetHosts = process.env.FLEET_HOSTS): string[] {
  if (fleetHosts && fleetHosts.trim()) {
    return fleetHosts.split(',').map(h => h.trim()).filter(Boolean);
  }
  return [`127.0.0.1:${port}`, `localhost:${port}`, `ll-server.tail3e28e1.ts.net:${port}`];
}

export function hostAllowed(host: string | string[] | undefined, list: string[]): boolean {
  const value = typeof host === 'string' ? host : undefined;
  if (!value) return false;
  return list.some(h => h.toLowerCase() === value.toLowerCase());
}

/**
 * Security headers set on every response. The Content-Security-Policy is omitted in
 * development (Vite injects inline scripts); everything else applies always.
 */
export function securityHeaders(development: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (!development) {
    headers['Content-Security-Policy'] =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
      "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
  }
  return headers;
}

/** Location of the post-token redirect: the request path (+ remaining query), never query-string-absolute. */
export function redirectLocation(pathname: string, query: string): string {
  const target = '/' + pathname.replace(/^\/+/, '');
  return target + (query ? `?${query}` : '');
}

/** The fleet_token Set-Cookie header value; `value` must be the derived cookie value, not the raw token. */
export function fleetCookie(value: string, secure: boolean): string {
  return `fleet_token=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure ? '; Secure' : ''}`;
}
