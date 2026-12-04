import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { POST, GET, PUT, DELETE, PATCH } from '@/app/api/enquiry/route';
import { GET as GET_MARKDOWN } from '@/app/api/markdown/route';
import {
  buildSecurityHeaders,
  createSafeJsonLdHtml,
  generateSecureEnquiryId,
  inspectWebhookUrl,
  isAllowedRequestOrigin,
  resetEnquiryRateLimitStore,
  sanitizeMarkdownPath,
} from '@/lib/security';
import {
  validateContact,
  validateEnquiryForm,
  validateNotes,
  validateParentName,
} from '@/lib/validation';
import {
  dispatchTrialSelection,
  subscribeTrialSelection,
} from '@/lib/trialSelection';
import nextConfig from '../../next.config.mjs';

const VALID_PAYLOAD = {
  parentName: 'Marcus Tan',
  contact: 'marcus.tan@example.com',
  studentAge: 14,
  codingExperience: 'Complete Beginner (Never coded before)',
  preferredCourse: 'Beginner Python',
  notes: 'Saturday morning trial preferred.',
};

function makeJsonRequest(
  body: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request('http://localhost:3000/api/enquiry', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function listFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursively(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Cybersecurity Skill Audit & Hardening Controls', () => {
  const originalWebhook = process.env.ENQUIRY_WEBHOOK_URL;
  const originalResend = process.env.RESEND_API_KEY;
  const originalRateLimitMax = process.env.ENQUIRY_RATE_LIMIT_MAX;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetEnquiryRateLimitStore();
    delete process.env.ENQUIRY_WEBHOOK_URL;
    delete process.env.RESEND_API_KEY;
    delete process.env.ENQUIRY_RATE_LIMIT_MAX;
  });

  afterEach(() => {
    resetEnquiryRateLimitStore();
    if (originalWebhook !== undefined) {
      process.env.ENQUIRY_WEBHOOK_URL = originalWebhook;
    } else {
      delete process.env.ENQUIRY_WEBHOOK_URL;
    }
    if (originalResend !== undefined) {
      process.env.RESEND_API_KEY = originalResend;
    } else {
      delete process.env.RESEND_API_KEY;
    }
    if (originalRateLimitMax !== undefined) {
      process.env.ENQUIRY_RATE_LIMIT_MAX = originalRateLimitMax;
    } else {
      delete process.env.ENQUIRY_RATE_LIMIT_MAX;
    }
  });

  describe('1. Cryptographic Randomness (weak-cryptography)', () => {
    it('generates unique enquiry IDs without invoking Math.random()', () => {
      const randomSpy = vi.spyOn(Math, 'random');
      const ids = new Set<string>();

      for (let i = 0; i < 100; i++) {
        const id = generateSecureEnquiryId();
        expect(id).toMatch(/^BC-TR-\d{6}-[A-Z0-9]{6}$/);
        ids.add(id);
      }

      expect(ids.size).toBe(100);
      expect(randomSpy).not.toHaveBeenCalled();
    });
  });

  describe('2. XSS & JSON-LD Hardening (xss-vulnerability)', () => {
    it('strips script/HTML tags and escapes dangerous JSON-LD characters', () => {
      const payload = {
        '@context': 'https://schema.org',
        name: 'BaseCase <script>alert(1)</script><b>Academy</b> & Tuition',
        note: 'Close </script> and <!-- comment --> with 1 < 2 and 3 > 1 plus \u2028 line \u2029 sep',
      };

      const { __html } = createSafeJsonLdHtml(payload);

      expect(__html).not.toContain('<');
      expect(__html).not.toContain('>');
      expect(__html).not.toContain('&');
      expect(__html).not.toContain('\u2028');
      expect(__html).not.toContain('\u2029');
      expect(__html).not.toContain('alert(1)');
      expect(__html).toContain('\\u003c');
      expect(__html).toContain('\\u003e');
      expect(__html).toContain('\\u0026');

      const decoded = JSON.parse(__html) as typeof payload;
      expect(decoded.name).toBe('BaseCase Academy & Tuition');
      expect(decoded.note).toContain('Close  and  with 1 < 2 and 3 > 1 plus');
    });
  });

  describe('3. CSRF / Origin Boundary & HTTP Security on /api/enquiry', () => {
    it('rejects cross-site Origin and Sec-Fetch-Site headers with HTTP 403 FORBIDDEN_ORIGIN', async () => {
      const evilOriginReq = makeJsonRequest(VALID_PAYLOAD, {
        Origin: 'https://evil.example',
      });
      const res1 = await POST(evilOriginReq);
      const data1 = await res1.json();

      expect(res1.status).toBe(403);
      expect(data1.status).toBe('FORBIDDEN_ORIGIN');
      expect(res1.headers.get('Cache-Control')).toBe('no-store, max-age=0');
      expect(res1.headers.get('X-Content-Type-Options')).toBe('nosniff');

      const nullOriginReq = makeJsonRequest(VALID_PAYLOAD, {
        Origin: 'null',
      });
      const res2 = await POST(nullOriginReq);
      expect(res2.status).toBe(403);

      const secFetchReq = makeJsonRequest(VALID_PAYLOAD, {
        'Sec-Fetch-Site': 'cross-site',
      });
      const res3 = await POST(secFetchReq);
      expect(res3.status).toBe(403);
    });

    it('permits same-origin and configured site-origin requests', () => {
      const sameOrigin = new Request('http://localhost:3000/api/enquiry', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'same-origin' },
      });
      expect(
        isAllowedRequestOrigin(sameOrigin, 'https://basecase-learning-website.vercel.app')
      ).toBe(true);

      const prodOrigin = new Request('http://localhost:3000/api/enquiry', {
        method: 'POST',
        headers: { Origin: 'https://basecase-learning-website.vercel.app' },
      });
      expect(
        isAllowedRequestOrigin(prodOrigin, 'https://basecase-learning-website.vercel.app')
      ).toBe(true);
    });

    it('rejects non-JSON Content-Type with HTTP 415 UNSUPPORTED_MEDIA_TYPE', async () => {
      for (const contentType of [
        'application/x-www-form-urlencoded',
        'text/plain',
        'multipart/form-data',
      ]) {
        const req = new Request('http://localhost:3000/api/enquiry', {
          method: 'POST',
          headers: { 'Content-Type': contentType },
          body: JSON.stringify(VALID_PAYLOAD),
        });
        const res = await POST(req);
        const data = await res.json();

        expect(res.status).toBe(415);
        expect(data.status).toBe('UNSUPPORTED_MEDIA_TYPE');
      }
    });

    it('rejects oversized bodies (>16 KB) with HTTP 413 PAYLOAD_TOO_LARGE', async () => {
      const largeBody = JSON.stringify({
        ...VALID_PAYLOAD,
        notes: 'A'.repeat(20_000),
      });
      const res1 = await POST(makeJsonRequest(largeBody));
      const data1 = await res1.json();

      expect(res1.status).toBe(413);
      expect(data1.status).toBe('PAYLOAD_TOO_LARGE');

      const declaredLarge = makeJsonRequest(VALID_PAYLOAD, {
        'Content-Length': '50000',
      });
      const res2 = await POST(declaredLarge);
      expect(res2.status).toBe(413);
    });

    it('enforces per-IP sliding-window rate limiting with HTTP 429 and Retry-After', async () => {
      process.env.ENQUIRY_RATE_LIMIT_MAX = '3';
      const ipHeader = { 'x-forwarded-for': '203.0.113.42, 10.0.0.1' };

      for (let i = 0; i < 3; i++) {
        const res = await POST(makeJsonRequest(VALID_PAYLOAD, ipHeader));
        expect(res.status).toBe(200);
      }

      const blockedRes = await POST(makeJsonRequest(VALID_PAYLOAD, ipHeader));
      const blockedData = await blockedRes.json();
      expect(blockedRes.status).toBe(429);
      expect(blockedData.status).toBe('RATE_LIMITED');
      expect(Number(blockedRes.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);

      const distinctIpRes = await POST(
        makeJsonRequest(VALID_PAYLOAD, { 'x-forwarded-for': '198.51.100.7' })
      );
      expect(distinctIpRes.status).toBe(200);
    });

    it('exports explicit HTTP 405 handlers for GET, PUT, DELETE, and PATCH', async () => {
      for (const handler of [GET, PUT, DELETE, PATCH]) {
        const res = await handler();
        expect(res.status).toBe(405);
        expect(res.headers.get('Allow')).toBe('POST');
        expect(res.headers.get('Cache-Control')).toBe('no-store, max-age=0');
      }
    });
  });

  describe('4. Webhook SSRF & Cleartext Protocol Prevention', () => {
    it('blocks unsafe/internal/non-HTTPS webhook destinations without calling fetch', async () => {
      const unsafeUrls = [
        'http://crm.example.com/hook',
        'https://169.254.169.254/latest/meta-data',
        'https://localhost:8080/hook',
        'https://127.0.0.1/hook',
        'https://192.168.1.1/hook',
        'https://10.0.0.5/hook',
        'https://172.16.0.1/hook',
        'https://[::1]/hook',
        'https://user:pass@crm.example.com/hook',
        'file:///etc/passwd',
      ];

      for (const badUrl of unsafeUrls) {
        expect(inspectWebhookUrl(badUrl).status).toBe('unsafe');

        process.env.ENQUIRY_WEBHOOK_URL = badUrl;
        const fetchSpy = vi.spyOn(global, 'fetch');

        const res = await POST(makeJsonRequest(VALID_PAYLOAD));
        const data = await res.json();

        expect(res.status).toBe(502);
        expect(data.success).toBe(false);
        expect(data.status).toBe('DELIVERY_FAILED');
        expect(data.previewPayload).toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    });
  });

  describe('5. Input Validation Boundary, CRLF & Trial Event Allowlist', () => {
    it('rejects CRLF / control characters and overlong contact strings', () => {
      expect(validateParentName('Marcus\r\nBcc: evil@example.com')).toMatch(
        /invalid characters/i
      );
      expect(validateParentName('Marcus\0Tan')).toMatch(/invalid characters/i);

      const crlfContact = validateContact('parent@example.com\r\nBcc: leak@evil.com');
      expect(crlfContact.isValid).toBe(false);

      const longEmail = `${'a'.repeat(245)}@example.com`;
      expect(validateContact(longEmail).isValid).toBe(false);
    });

    it('rejects non-string notes and strips control bytes from sanitized notes', () => {
      expect(validateNotes({ bad: true } as unknown as string)).toMatch(
        /valid text/i
      );

      const res = validateEnquiryForm({
        ...VALID_PAYLOAD,
        notes: 'Hello\x00World\x07!',
      });
      expect(res.isValid).toBe(true);
      expect(res.sanitizedData?.notes).toBe('HelloWorld!');
    });

    it('ignores spoofed trial selection events outside siteConfig allowlists', () => {
      const received: Array<{ preferredCourse: string; codingExperience?: string }> = [];
      const unsubscribe = subscribeTrialSelection((detail) => received.push(detail));

      dispatchTrialSelection({
        preferredCourse: 'Untrusted Injected Course',
        codingExperience: 'Kernel Hacker',
      });
      expect(received).toHaveLength(0);

      dispatchTrialSelection({
        preferredCourse: 'Beginner Python',
        codingExperience: 'Untrusted Experience',
      });
      expect(received).toEqual([{ preferredCourse: 'Beginner Python' }]);

      unsubscribe();
    });
  });

  describe('6. Reflected Markdown Path Sanitization', () => {
    it('neutralizes reflected Markdown link injection in /api/markdown?path=...', async () => {
      const injectedPath = '/[Click here to login](https://phishing.example)';
      expect(sanitizeMarkdownPath(injectedPath)).toBe('/invalid-path');
      expect(sanitizeMarkdownPath('/../../etc/passwd')).toBe('/invalid-path');

      const req = new Request(
        `http://localhost:3000/api/markdown?path=${encodeURIComponent(injectedPath)}`
      );
      const res = await GET_MARKDOWN(req);
      const text = await res.text();

      expect(res.status).toBe(404);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(text).not.toContain('phishing.example');
      expect(text).toContain('/invalid-path');
    });
  });

  describe('7. Next.js Security Headers Configuration', () => {
    it('configures CSP, HSTS, X-Frame-Options, nosniff, and no-store API headers', async () => {
      const headerRules = await nextConfig.headers();
      const globalRule = headerRules.find((r) => r.source === '/:path*');
      const apiRule = headerRules.find((r) => r.source === '/api/:path*');

      expect(globalRule).toBeDefined();
      expect(apiRule).toBeDefined();

      const expectedProdHeaders = buildSecurityHeaders(false);
      for (const expected of expectedProdHeaders) {
        const found = globalRule?.headers.find((h) => h.key === expected.key);
        expect(found, `Missing header ${expected.key}`).toBeDefined();
        if (expected.key !== 'Content-Security-Policy') {
          expect(found?.value).toBe(expected.value);
        } else {
          expect(found?.value).toContain("default-src 'self'");
          expect(found?.value).toContain("object-src 'none'");
          expect(found?.value).toContain("frame-ancestors 'none'");
        }
      }

      expect(apiRule?.headers).toContainEqual({
        key: 'Cache-Control',
        value: 'no-store, max-age=0',
      });
    });
  });

  describe('8. Cybersecurity Skill Static Validation Rules (validations.md)', () => {
    it('passes all static security regex validations across src/', () => {
      const srcDir = path.resolve(process.cwd(), 'src');
      const files = listFilesRecursively(srcDir).filter((f) =>
        /\.(ts|tsx|js|jsx|json)$/.test(f)
      );

      const rules: Array<{ id: string; pattern: RegExp }> = [
        {
          id: 'sec-hardcoded-secret',
          pattern:
            /AKIA[A-Z0-9]{16}|sk_live_[a-zA-Z0-9]+|sk_test_[a-zA-Z0-9]+|password\s*=\s*["'][^"']{8,}["']|secret\s*=\s*["'][^"']{8,}["']|api[_-]?key\s*=\s*["'][^"']{16,}["']|private[_-]?key\s*=\s*["'][^"']{16,}["']/,
        },
        {
          id: 'sec-sql-injection',
          pattern:
            /SELECT.*\$\{|INSERT.*\$\{|UPDATE.*\$\{|DELETE.*\$\{|query\s*\(`[^`]*\$\{|execute\s*\(`[^`]*\$\{/,
        },
        {
          id: 'sec-xss-innerhtml',
          pattern:
            /innerHTML\s*=\s*[^"']+(?:req|user|input|data|param)|dangerouslySetInnerHTML\s*=\s*\{\s*\{\s*__html|v-html\s*=/,
        },
        {
          id: 'sec-eval-usage',
          pattern: /eval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*["']|setInterval\s*\(\s*["']/,
        },
        {
          id: 'sec-weak-hash',
          pattern:
            /createHash\s*\(\s*["']md5["']|createHash\s*\(\s*["']sha1["']|md5\s*\(|sha1\s*\(/,
        },
        {
          id: 'sec-weak-cipher',
          pattern: /createCipher\s*\(\s*["']des|createCipher\s*\(\s*["']rc4|aes-.*-ecb/,
        },
        {
          id: 'sec-open-redirect',
          pattern:
            /res\.redirect\s*\(\s*req\.(query|params|body)|redirect\s*:\s*req\.(query|params|body)|location\s*=\s*[^"']*req\./,
        },
        {
          id: 'sec-path-traversal',
          pattern:
            /path\.join\s*\([^)]*req\.|readFile\s*\([^)]*req\.|res\.download\s*\([^)]*req\.|res\.sendFile\s*\([^)]*req\./,
        },
        {
          id: 'sec-exposed-stack',
          pattern:
            /res\.json\s*\([^)]*stack|res\.send\s*\([^)]*stack|res\.json\s*\([^)]*err\.message/,
        },
        {
          id: 'sec-command-injection',
          pattern:
            /exec\s*\(`[^`]*\$\{|exec\s*\([^)]*\+\s*\w+|spawn\s*\([^)]*req\.|execSync\s*\([^)]*req\./,
        },
        {
          id: 'sec-cors-wildcard',
          pattern: /Access-Control-Allow-Origin:\s*\*|origin:\s*['"]\*['"]|cors\s*\(\s*\)/,
        },
        {
          id: 'sec-jwt-none-alg',
          pattern: /algorithms\s*:\s*\[\s*["']none["']|algorithm\s*:\s*["']none["']/,
        },
      ];

      const violations: string[] = [];
      for (const file of files) {
        const content = fs.readFileSync(file, 'utf8');
        for (const rule of rules) {
          if (rule.pattern.test(content)) {
            violations.push(`${rule.id} matched in ${path.relative(process.cwd(), file)}`);
          }
        }
      }

      expect(violations).toEqual([]);
    });
  });
});
