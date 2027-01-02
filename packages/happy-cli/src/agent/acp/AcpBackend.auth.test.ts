import { describe, expect, it } from 'vitest';
import { describeAcpError, resolveAcpApiKeyAuthMethod } from './AcpBackend';

const antigravityMethods = [
  { id: 'oauth-personal' },
  { id: 'gemini-api-key' },
];

describe('resolveAcpApiKeyAuthMethod', () => {
  it('selects the API-key method for Antigravity when a key is present', () => {
    expect(resolveAcpApiKeyAuthMethod('agy', antigravityMethods, 'key-123')).toBe('gemini-api-key');
    expect(resolveAcpApiKeyAuthMethod('antigravity', antigravityMethods, 'key-123')).toBe('gemini-api-key');
  });

  it('leaves OAuth alone when the key is absent or blank', () => {
    expect(resolveAcpApiKeyAuthMethod('agy', antigravityMethods, undefined)).toBeNull();
    expect(resolveAcpApiKeyAuthMethod('agy', antigravityMethods, '   ')).toBeNull();
  });

  it('does not add authentication to other ACP agents', () => {
    expect(resolveAcpApiKeyAuthMethod('gemini', antigravityMethods, 'key-123')).toBeNull();
    expect(resolveAcpApiKeyAuthMethod('cursor', antigravityMethods, 'key-123')).toBeNull();
  });

  it('does nothing when the agent does not advertise the API-key method', () => {
    expect(resolveAcpApiKeyAuthMethod('agy', [{ id: 'oauth-personal' }], 'key-123')).toBeNull();
    expect(resolveAcpApiKeyAuthMethod('agy', undefined, 'key-123')).toBeNull();
  });
});

describe('describeAcpError', () => {
  it('keeps the JSON-RPC code and message of a non-Error rejection', () => {
    expect(describeAcpError('gemini', { code: -32000, message: 'Authentication required' }))
      .toBe('code -32000: Authentication required');
  });

  it('tells an Antigravity user what an authentication failure needs', () => {
    const detail = describeAcpError('agy', { code: -32000, message: 'Authentication required' });
    expect(detail).toContain('Authentication required');
    expect(detail).toContain('GEMINI_API_KEY');
  });

  it('does not add the Antigravity hint to another agent', () => {
    const detail = describeAcpError('gemini', { code: -32000, message: 'Authentication required' });
    expect(detail).not.toContain('GEMINI_API_KEY');
  });

  it('tells a Grok user what an authentication failure needs', () => {
    const detail = describeAcpError('grok', { code: -32000, message: 'Authentication required' });
    expect(detail).toContain('Authentication required');
    expect(detail).toContain('grok login');
    expect(detail).toContain('XAI_API_KEY');
  });

  it('falls back to the object shape when there is no message', () => {
    expect(describeAcpError('gemini', { reason: 'boom' })).toBe('{"reason":"boom"}');
  });
});
