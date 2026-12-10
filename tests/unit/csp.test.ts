import { generateNonce, buildCspHeader, CSP_NONCE_HEADER } from '../../src/lib/security/csp';

describe('CSP Module', () => {
    describe('generateNonce', () => {
        it('returns a base64 string of expected length', () => {
            const nonce = generateNonce();
            // 16 bytes → 24 chars base64
            expect(typeof nonce).toBe('string');
            expect(nonce.length).toBe(24);
            // Validate base64 charset
            expect(nonce).toMatch(/^[A-Za-z0-9+/=]+$/);
        });

        it('produces unique values per call', () => {
            const nonces = new Set(Array.from({ length: 100 }, () => generateNonce()));
            // All 100 should be unique (collision probability is astronomically low)
            expect(nonces.size).toBe(100);
        });
    });

    describe('buildCspHeader', () => {
        const nonce = generateNonce();

        it('includes nonce in script-src', () => {
            const csp = buildCspHeader(nonce);
            expect(csp).toContain(`'nonce-${nonce}'`);
            expect(csp).toContain('script-src');
        });

        it('style-src uses unsafe-inline (no nonce)', () => {
            // Nonce in style-src invalidates 'unsafe-inline' per CSP L3,
            // which would block every `style=""` attribute. Drop the
            // nonce; <style> tags are already kept out by the style
            // guardrail.
            const csp = buildCspHeader(nonce);
            const styleSrc = csp.split(';').find(d => d.trim().startsWith('style-src'))!;
            expect(styleSrc).toContain("'unsafe-inline'");
            expect(styleSrc).not.toContain(`'nonce-${nonce}'`);
        });

        it('includes strict-dynamic for script-src', () => {
            const csp = buildCspHeader(nonce);
            expect(csp).toContain("'strict-dynamic'");
        });

        it('does NOT include unsafe-eval in production mode', () => {
            const csp = buildCspHeader(nonce, false);
            expect(csp).not.toContain("'unsafe-eval'");
        });

        it('does NOT include unsafe-inline in script-src in production mode', () => {
            const csp = buildCspHeader(nonce, false);
            const scriptSrc = csp.split(';').find(d => d.trim().startsWith('script-src'));
            expect(scriptSrc).not.toContain("'unsafe-inline'");
        });

        it('DOES include unsafe-inline in style-src in production mode', () => {
            // Style attributes can't be nonced (per CSP L3), so we
            // accept 'unsafe-inline' on style-src. <style> tags stay
            // nonce-gated because nonce takes precedence there.
            const csp = buildCspHeader(nonce, false);
            const styleSrc = csp.split(';').find(d => d.trim().startsWith('style-src'));
            expect(styleSrc).toContain("'unsafe-inline'");
        });

        it('includes unsafe-eval in development mode for HMR', () => {
            const csp = buildCspHeader(nonce, true);
            expect(csp).toContain("'unsafe-eval'");
        });

        it('includes unsafe-inline for style-src in development mode', () => {
            const csp = buildCspHeader(nonce, true);
            // style-src should have unsafe-inline for dev
            const styleSrc = csp.split(';').find(d => d.trim().startsWith('style-src'));
            expect(styleSrc).toContain("'unsafe-inline'");
        });

        it('includes all required security directives', () => {
            const csp = buildCspHeader(nonce);
            expect(csp).toContain("default-src 'self'");
            expect(csp).toContain("object-src 'none'");
            expect(csp).toContain("base-uri 'self'");
            expect(csp).toContain("frame-ancestors 'none'");
            expect(csp).toContain("form-action 'self'");
        });

        it('admits no third-party font or style host (Islestone serves its own)', () => {
            const csp = buildCspHeader(nonce);
            expect(csp).not.toContain('fonts.googleapis.com');
            expect(csp).not.toContain('fonts.gstatic.com');
        });

        it('allows blob: in connect-src for PDF downloads', () => {
            const csp = buildCspHeader(nonce);
            expect(csp).toContain('blob:');
        });

        describe('connect-src names its origins (sub-phase 4.2a, decision 383)', () => {
            const sourcesOf = (csp: string, directive: string): string[] =>
                (csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${directive} `)) ?? '').split(/\s+/).slice(1);
            const saved = { app: process.env.NEXT_PUBLIC_APP_URL, collab: process.env.NEXT_PUBLIC_COLLAB_URL };
            afterEach(() => {
                for (const [key, value] of [['NEXT_PUBLIC_APP_URL', saved.app], ['NEXT_PUBLIC_COLLAB_URL', saved.collab]] as const) {
                    if (value === undefined) delete process.env[key];
                    else process.env[key] = value;
                }
            });

            it('is exactly the app, blob: and the collaboration origin in production', () => {
                process.env.NEXT_PUBLIC_APP_URL = 'https://islestone.cloud';
                delete process.env.NEXT_PUBLIC_COLLAB_URL;
                expect(sourcesOf(buildCspHeader(nonce), 'connect-src')).toEqual(["'self'", 'blob:', 'wss://islestone.cloud']);
            });

            it('names no scheme-only source and no wildcard host, so the tldraw tracking request is refused', () => {
                process.env.NEXT_PUBLIC_APP_URL = 'https://islestone.cloud';
                process.env.NEXT_PUBLIC_COLLAB_URL = 'wss://collab.example.test/collab';
                for (const dev of [false, true]) {
                    const sources = sourcesOf(buildCspHeader(nonce, dev), 'connect-src');
                    expect(sources.length).toBeGreaterThan(0);
                    // A scheme alone (`https:`) or `*` would admit any host.
                    expect(sources.filter((s) => /^[a-z][a-z0-9+.-]*:$/.test(s) && s !== 'blob:')).toEqual([]);
                    expect(sources).not.toContain('*');
                    // No source can match tldraw's CDN.
                    expect(sources.filter((s) => s.includes('tldraw') || s.startsWith('https://*'))).toEqual([]);
                    expect(sources).toContain('wss://collab.example.test');
                }
            });

            it('still lets images come from https: (only connect-src narrowed)', () => {
                expect(sourcesOf(buildCspHeader(nonce), 'img-src')).toContain('https:');
            });

            it("lets images come from the page's own blob: URLs (4.4b: an upload's preview before it is sent)", () => {
                expect(sourcesOf(buildCspHeader(nonce), 'img-src')).toEqual(["'self'", 'data:', 'blob:', 'https:']);
            });
        });

        it('includes report-uri for violation reporting (sub-phase 1.6)', () => {
            const csp = buildCspHeader(nonce);
            expect(csp).toContain('report-uri');
            expect(csp).toContain('/api/security/csp-report');
            expect(csp).toContain('report-to csp-endpoint');
        });

        it('includes upgrade-insecure-requests in production', () => {
            const csp = buildCspHeader(nonce, false);
            expect(csp).toContain('upgrade-insecure-requests');
        });

        it('omits upgrade-insecure-requests in development', () => {
            const csp = buildCspHeader(nonce, true);
            expect(csp).not.toContain('upgrade-insecure-requests');
        });

        it('allows WebSocket connections in development mode', () => {
            const csp = buildCspHeader(nonce, true);
            expect(csp).toContain('ws://localhost:*');
        });
    });

    describe('CSP_NONCE_HEADER', () => {
        it('is the expected header name', () => {
            expect(CSP_NONCE_HEADER).toBe('x-csp-nonce');
        });
    });
});
