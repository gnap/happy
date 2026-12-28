import { describe, expect, it } from 'vitest';
import { genUiActionEnabled, isSafeGenUiHttpsUrl } from './genUiActions';

describe('genUiActionEnabled', () => {
    it('allows message only with a session, copy, and plain https open links', () => {
        expect(genUiActionEnabled({ type: 'message', text: 'Continue' }, { sessionId: 's1' })).toBe(true);
        expect(genUiActionEnabled({ type: 'message', text: 'Continue' })).toBe(false);
        expect(genUiActionEnabled({ type: 'copy', text: 'hello' })).toBe(true);
        expect(genUiActionEnabled({ type: 'copy' })).toBe(false);
        expect(genUiActionEnabled({ type: 'open', url: 'https://example.com/path?q=1' })).toBe(true);
    });

    it('rejects non-https, malformed, credentialed and local links', () => {
        expect(isSafeGenUiHttpsUrl('http://example.com')).toBe(false);
        expect(isSafeGenUiHttpsUrl('https://user:pass@example.com')).toBe(false);
        expect(isSafeGenUiHttpsUrl('https://example.com/a b')).toBe(false);
        expect(isSafeGenUiHttpsUrl('https://example.com\\path')).toBe(false);
        expect(isSafeGenUiHttpsUrl('javascript:alert(1)')).toBe(false);
        expect(isSafeGenUiHttpsUrl('https://')).toBe(false);
        expect(genUiActionEnabled({ type: 'open', url: 'http://example.com' })).toBe(false);
    });

    it('keeps secret, plugin, tool and unknown actions inert in a message embed', () => {
        expect(genUiActionEnabled({ type: 'secret' })).toBe(false);
        expect(genUiActionEnabled({ type: 'cluster_secret' })).toBe(false);
        expect(genUiActionEnabled({ type: 'plugin' })).toBe(false);
        expect(genUiActionEnabled({ type: 'tool' })).toBe(false);
        expect(genUiActionEnabled({ type: 'something-new' })).toBe(false);
        expect(genUiActionEnabled(undefined)).toBe(false);
    });
});
