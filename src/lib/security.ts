const ENQUIRY_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const UNBIASED_BYTE_LIMIT = 252; // Largest multiple of 36 strictly <= 256 (36 * 7)
const ENQUIRY_ID_SUFFIX_LENGTH = 6;

const PLACEHOLDER_WEBHOOK_VALUES = new Set([
  'demo',
  'disabled',
  'none',
  'undefined',
]);

const FORBIDDEN_HOSTNAMES = new Set([
  'localhost',
  '0.0.0.0',
  '::1',
  '::',
  '0:0:0:0:0:0:0:1',
  '0:0:0:0:0:0:0:0',
]);

const MAX_RATE_LIMIT_TRACKED_IPS = 2000;
const DEFAULT_RATE_LIMIT_MAX = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 600_000;
const rateLimitStore = new Map<string, number[]>();

/**
 * Generates a cryptographically random trial enquiry reference ID.
 * Format: BC-TR-YYYYMM-XXXXXX
 */
export function generateSecureEnquiryId(now: Date = new Date()): string {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('Cryptographically secure random generator is unavailable.');
  }

  let suffix = '';
  const buffer = new Uint8Array(16);
  while (suffix.length < ENQUIRY_ID_SUFFIX_LENGTH) {
    cryptoApi.getRandomValues(buffer);
    for (let i = 0; i < buffer.length && suffix.length < ENQUIRY_ID_SUFFIX_LENGTH; i++) {
      const byte = buffer[i];
      if (byte < UNBIASED_BYTE_LIMIT) {
        suffix += ENQUIRY_ID_ALPHABET[byte % ENQUIRY_ID_ALPHABET.length];
      }
    }
  }

  const dateStr = now.toISOString().slice(0, 7).replace('-', '');
  return `BC-TR-${dateStr}-${suffix}`;
}

/**
 * Strips script tags, HTML tags, and ASCII control characters from structured text.
 */
export function sanitizeTextFragment(value: string): string {
  return value
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim();
}

function sanitizeJsonLdValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return sanitizeTextFragment(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonLdValue(item));
  }
  if (typeof value === 'object') {
    const sanitizedObject: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      if (entryValue !== undefined) {
        sanitizedObject[key] = sanitizeJsonLdValue(entryValue);
      }
    }
    return sanitizedObject;
  }
  return undefined;
}

/**
 * Produces an HTML-safe JSON-LD payload object for React script tags.
 */
export function createSafeJsonLdHtml(schema: unknown): { __html: string } {
  const sanitized = sanitizeJsonLdValue(schema);
  const serialized = JSON.stringify(sanitized) ?? '{}';
  const escaped = serialized
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  return { __html: escaped };
}

function tryParseOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Verifies that browser-originated requests come from an allowed same-origin source.
 * Requests without an Origin header (e.g., server-side checks) remain permitted unless
 * Sec-Fetch-Site explicitly signals a cross-site request.
 */
export function isAllowedRequestOrigin(
  request: Request,
  configuredSiteUrl: string
): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const originHeader = request.headers.get('origin');
  if (originHeader === null) {
    return true;
  }

  const trimmedOrigin = originHeader.trim();
  if (!trimmedOrigin || trimmedOrigin.toLowerCase() === 'null') {
    return false;
  }

  const requestOrigin = tryParseOrigin(trimmedOrigin);
  if (!requestOrigin) {
    return false;
  }

  const allowedOrigins = new Set<string>();
  const currentRequestOrigin = tryParseOrigin(request.url);
  if (currentRequestOrigin) {
    allowedOrigins.add(currentRequestOrigin);
  }

  const configuredOrigin = tryParseOrigin(configuredSiteUrl);
  if (configuredOrigin) {
    allowedOrigins.add(configuredOrigin);
  }

  const extraOrigins = process.env.ALLOWED_ORIGINS;
  if (extraOrigins) {
    for (const candidate of extraOrigins.split(',')) {
      const parsed = tryParseOrigin(candidate.trim());
      if (parsed) {
        allowedOrigins.add(parsed);
      }
    }
  }

  return allowedOrigins.has(requestOrigin);
}

function isPrivateOrReservedIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) {
    return false;
  }

  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet < 0 || octet > 255)) {
    return true;
  }

  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a >= 224) {
    return true;
  }
  return false;
}

function isUnsafeHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  const bareHost =
    normalized.startsWith('[') && normalized.endsWith(']')
      ? normalized.slice(1, -1)
      : normalized;

  if (!bareHost || FORBIDDEN_HOSTNAMES.has(bareHost)) {
    return true;
  }
  if (
    bareHost.endsWith('.localhost') ||
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal')
  ) {
    return true;
  }
  if (isPrivateOrReservedIpv4(bareHost)) {
    return true;
  }

  if (bareHost.includes(':')) {
    if (
      bareHost.startsWith('fc') ||
      bareHost.startsWith('fd') ||
      bareHost.startsWith('fe8') ||
      bareHost.startsWith('fe9') ||
      bareHost.startsWith('fea') ||
      bareHost.startsWith('feb') ||
      bareHost.startsWith('::ffff:')
    ) {
      return true;
    }
  }

  return false;
}

export type WebhookInspectionResult =
  | { status: 'unconfigured' }
  | { status: 'valid'; url: string }
  | { status: 'unsafe'; reason: string };

/**
 * Validates configured webhook URLs against HTTPS-only and SSRF destination rules.
 */
export function inspectWebhookUrl(
  rawUrl: string | undefined
): WebhookInspectionResult {
  const trimmed = rawUrl?.trim();
  if (!trimmed || PLACEHOLDER_WEBHOOK_VALUES.has(trimmed.toLowerCase())) {
    return { status: 'unconfigured' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { status: 'unsafe', reason: 'Webhook URL is malformed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { status: 'unsafe', reason: 'Webhook URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return {
      status: 'unsafe',
      reason: 'Webhook URL must not include embedded credentials.',
    };
  }
  if (isUnsafeHostname(parsed.hostname)) {
    return {
      status: 'unsafe',
      reason: 'Webhook destination resolves to a private or reserved host.',
    };
  }

  return { status: 'valid', url: trimmed };
}

function extractClientIp(request: Request): string | null {
  const vercelForwardedFor = request.headers.get('x-vercel-forwarded-for');
  if (vercelForwardedFor) {
    const first = vercelForwardedFor.split(',')[0]?.trim();
    if (first) return first;
  }

  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    const first = forwardedFor.split(',')[0]?.trim();
    if (first) return first;
  }

  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;

  if (process.env.ENQUIRY_RATE_LIMIT_FORCE === 'true') {
    return 'local-client';
  }

  return null;
}

/**
 * Resets the in-memory sliding-window enquiry rate limiter store (for tests).
 */
export function resetEnquiryRateLimitStore(): void {
  rateLimitStore.clear();
}

/**
 * Applies an in-memory per-IP sliding-window rate limit when client IP headers exist
 * or ENQUIRY_RATE_LIMIT_FORCE=true.
 */
export function checkEnquiryRateLimit(
  request: Request,
  nowMs: number = Date.now()
): { allowed: boolean; retryAfterSeconds?: number } {
  const clientIp = extractClientIp(request);
  if (!clientIp) {
    return { allowed: true };
  }

  const parsedMax = Number(process.env.ENQUIRY_RATE_LIMIT_MAX);
  const maxRequests =
    Number.isInteger(parsedMax) && parsedMax > 0
      ? parsedMax
      : DEFAULT_RATE_LIMIT_MAX;

  const parsedWindow = Number(process.env.ENQUIRY_RATE_LIMIT_WINDOW_MS);
  const windowMs =
    Number.isInteger(parsedWindow) && parsedWindow > 0
      ? parsedWindow
      : DEFAULT_RATE_LIMIT_WINDOW_MS;

  const existing = rateLimitStore.get(clientIp) || [];
  const recent = existing.filter((ts) => nowMs - ts < windowMs);

  if (recent.length >= maxRequests) {
    rateLimitStore.set(clientIp, recent);
    const oldestTimestamp = recent[0];
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((windowMs - (nowMs - oldestTimestamp)) / 1000)
    );
    return { allowed: false, retryAfterSeconds };
  }

  if (!rateLimitStore.has(clientIp) && rateLimitStore.size >= MAX_RATE_LIMIT_TRACKED_IPS) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (oldestKey !== undefined) {
      rateLimitStore.delete(oldestKey);
    }
  }

  recent.push(nowMs);
  rateLimitStore.set(clientIp, recent);
  return { allowed: true };
}

/**
 * Validates and normalizes requested route paths for the Markdown API endpoint.
 */
export function sanitizeMarkdownPath(rawPath: string | null): string {
  const trimmed = (rawPath || '/').trim();
  const normalized = trimmed.replace(/\/+$/, '') || '/';
  if (
    normalized.length > 120 ||
    normalized.includes('..') ||
    !/^\/[a-zA-Z0-9/_-]*$/.test(normalized)
  ) {
    return '/invalid-path';
  }
  return normalized;
}

/**
 * Returns the canonical baseline HTTP security headers applied across all routes.
 */
export function buildSecurityHeaders(
  isDev: boolean = false
): Array<{ key: string; value: string }> {
  const cspDirectives = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];

  if (!isDev) {
    cspDirectives.push('upgrade-insecure-requests');
  }

  return [
    { key: 'Content-Security-Policy', value: cspDirectives.join('; ') },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    {
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), browsing-topics=(), payment=()',
    },
    {
      key: 'Strict-Transport-Security',
      value: 'max-age=63072000; includeSubDomains; preload',
    },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
    { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
    { key: 'X-DNS-Prefetch-Control', value: 'off' },
  ];
}
