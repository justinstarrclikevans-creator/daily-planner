// Run: node test-page-snapshots.js   (from mac-daemon/) — pure classification checks, no browser/network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyCapture } = require('./page-snapshots');

const target = { url: 'https://app.example.com/dashboard', expectSelector: '#account-menu', loginUrlPatterns: ['/welcome-back'] };

test('logged-in marker present → ok, even if a password field exists (e.g. settings page)', () => {
    const r = classifyCapture(target, { finalUrl: target.url, probe: { expectFound: true, hasPassword: true } });
    assert.equal(r.status, 'ok');
});

test('redirect to login URL → auth_required', () => {
    const r = classifyCapture(target, { finalUrl: 'https://app.example.com/login?next=/dashboard', probe: { expectFound: false } });
    assert.equal(r.status, 'auth_required');
    assert.match(r.reason, /login/);
});

test('SSO bounce to a different host → auth_required', () => {
    const r = classifyCapture({ url: 'https://app.example.com/' }, { finalUrl: 'https://accounts.google.com/v3/signin', probe: {} });
    assert.equal(r.status, 'auth_required');
});

test('custom loginUrlPatterns are honoured', () => {
    const r = classifyCapture(target, { finalUrl: 'https://app.example.com/welcome-back', probe: {} });
    assert.equal(r.status, 'auth_required');
});

test('pattern contained in the target URL itself is ignored', () => {
    const t = { url: 'https://example.com/auth/admin' };
    const r = classifyCapture(t, { finalUrl: 'https://example.com/auth/admin', probe: { hasPassword: false } });
    assert.equal(r.status, 'ok');
});

test('visible password field (MFA / login form on same URL) → auth_required', () => {
    const r = classifyCapture({ url: 'https://x.com/home' }, { finalUrl: 'https://x.com/home', probe: { hasPassword: true } });
    assert.equal(r.status, 'auth_required');
});

test('CAPTCHA challenge → auth_required', () => {
    const r = classifyCapture({ url: 'https://x.com/' }, { finalUrl: 'https://x.com/', probe: { hasChallenge: true } });
    assert.equal(r.status, 'auth_required');
    assert.match(r.reason, /CAPTCHA/);
});

test('missing logged-in marker → auth_required', () => {
    const r = classifyCapture(target, { finalUrl: target.url, probe: { expectFound: false } });
    assert.equal(r.status, 'auth_required');
});

test('network failure → error', () => {
    const r = classifyCapture(target, { navError: 'Navigation failed: net::ERR_INTERNET_DISCONNECTED' });
    assert.equal(r.status, 'error');
    assert.match(r.reason, /ERR_INTERNET_DISCONNECTED/);
});

test('no probe result → error', () => {
    assert.equal(classifyCapture(target, { finalUrl: target.url, probe: null }).status, 'error');
});
