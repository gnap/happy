import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { normalizeRawMessage } from './typesRaw';

/**
 * WOLOG Content Normalization Tests
 *
 * These tests verify the Zod transform approach handles:
 * 1. Hyphenated types (tool-call, tool-call-result) → Canonical (tool_use, tool_result)
 * 2. Canonical types pass through unchanged (idempotency)
 * 3. Unknown fields are preserved (future API compatibility)
 * 4. Unexpected data formats are handled gracefully
 * 5. Backwards compatibility with old CLI messages
 * 6. Cross-agent compatibility (Claude SDK, Codex, Gemini)
 */

// Import the actual schemas from typesRaw.ts
// Note: We're testing the schemas as black boxes through their public API
import { RawRecordSchema } from './typesRaw';

describe('Zod Transform - WOLOG Content Normalization', () => {

    describe('Accepts and transforms hyphenated types', () => {
        it('transforms tool-call to tool_use with field remapping', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool-call',
                                callId: 'call_abc123',
                                name: 'Bash',
                                input: { command: 'ls -la' }
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const firstItem = content.data.message.content[0];
                    expect(firstItem.type).toBe('tool_use');
                    if (firstItem.type === 'tool_use') {
                        expect(firstItem.id).toBe('call_abc123');  // callId → id
                        expect(firstItem.name).toBe('Bash');
                        expect(firstItem.input).toEqual({ command: 'ls -la' });
                    }
                }
            }
        });

        it('transforms tool-call-result to tool_result with field remapping', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool-call-result',
                                callId: 'call_abc123',
                                output: 'file1.txt\nfile2.txt',
                                is_error: false
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'user') {
                    const msgContent = content.data.message.content;
                    if (Array.isArray(msgContent) && msgContent[0].type === 'tool_result') {
                        expect(msgContent[0].type).toBe('tool_result');
                        expect(msgContent[0].tool_use_id).toBe('call_abc123');  // callId → tool_use_id
                        expect(msgContent[0].content).toBe('file1.txt\nfile2.txt');  // output → content
                        expect(msgContent[0].is_error).toBe(false);
                    }
                }
            }
        });

        it('preserves unknown fields for future compatibility', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool-call',
                                callId: 'call_xyz',
                                name: 'Read',
                                input: {},
                                futureField: 'some_value',  // Unknown field
                                metadata: { timestamp: 123 }  // Unknown nested field
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const firstItem: any = content.data.message.content[0];
                    expect(firstItem.type).toBe('tool_use');
                    expect(firstItem.id).toBe('call_xyz');
                    // Verify unknown fields are preserved
                    expect(firstItem.futureField).toBe('some_value');
                    expect(firstItem.metadata).toEqual({ timestamp: 123 });
                }
            }
        });
    });

    describe('Accepts canonical underscore types without transformation (idempotency)', () => {
        it('passes through tool_use unchanged', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool_use',
                                id: 'call_123',
                                name: 'Write',
                                input: { file_path: '/test.txt' }
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const firstItem = content.data.message.content[0];
                    expect(firstItem.type).toBe('tool_use');
                    if (firstItem.type === 'tool_use') {
                        expect(firstItem.id).toBe('call_123');
                        expect(firstItem.name).toBe('Write');
                    }
                }
            }
        });

        it('passes through tool_result unchanged', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool_result',
                                tool_use_id: 'call_123',
                                content: 'Success',
                                is_error: false
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'user') {
                    const msgContent = content.data.message.content;
                    if (Array.isArray(msgContent) && msgContent[0].type === 'tool_result') {
                        expect(msgContent[0].type).toBe('tool_result');
                        expect(msgContent[0].tool_use_id).toBe('call_123');
                        expect(msgContent[0].content).toBe('Success');
                    }
                }
            }
        });

        it('passes through text content unchanged', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'text',
                                text: 'Hello world'
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const firstItem = content.data.message.content[0];
                    expect(firstItem.type).toBe('text');
                    if (firstItem.type === 'text') {
                        expect(firstItem.text).toBe('Hello world');
                    }
                }
            }
        });
    });

    describe('Rejects unknown content types with clear errors', () => {
        it('fails validation for unknown type with clear error message', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'unknown-type',
                                data: 'some data'
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(false);
            if (!result.success) {
                // Verify error includes information about expected types
                expect(result.error.issues).toBeDefined();
                expect(result.error.issues.length).toBeGreaterThan(0);
                // The error should be about invalid union (discriminated union mismatch)
                const firstIssue = result.error.issues[0];
                expect(firstIssue.code).toBe('invalid_union');
            }
        });
    });

    describe('Handles mixed hyphenated and canonical in same message', () => {
        it('transforms mixed content array correctly', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [
                                { type: 'text', text: 'Running command...' },
                                { type: 'tool-call', callId: 'call_1', name: 'Bash', input: { command: 'ls' } },
                                { type: 'tool_use', id: 'call_2', name: 'Read', input: { file_path: '/test.txt' } }
                            ]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const items = content.data.message.content;

                    // Text passes through
                    expect(items[0].type).toBe('text');

                    // tool-call transformed to tool_use
                    expect(items[1].type).toBe('tool_use');
                    if (items[1].type === 'tool_use') {
                        expect(items[1].id).toBe('call_1');
                    }

                    // tool_use passes through
                    expect(items[2].type).toBe('tool_use');
                    if (items[2].type === 'tool_use') {
                        expect(items[2].id).toBe('call_2');
                    }
                }
            }
        });

        it('handles tool results with both hyphenated and canonical', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [
                                { type: 'tool-call-result', callId: 'call_1', output: 'result1' },
                                { type: 'tool_result', tool_use_id: 'call_2', content: 'result2' }
                            ]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'user') {
                    const items = content.data.message.content;
                    if (Array.isArray(items)) {
                        // Both normalized to tool_result
                        expect(items[0].type).toBe('tool_result');
                        if (items[0].type === 'tool_result') {
                            expect(items[0].tool_use_id).toBe('call_1');
                            expect(items[0].content).toBe('result1');
                        }

                        expect(items[1].type).toBe('tool_result');
                        if (items[1].type === 'tool_result') {
                            expect(items[1].tool_use_id).toBe('call_2');
                            expect(items[1].content).toBe('result2');
                        }
                    }
                }
            }
        });
    });

    describe('Backwards compatibility with old CLI messages', () => {
        it('handles old CLI with canonical underscore types', () => {
            const oldCliMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [
                                { type: 'tool_use', id: 'call_old', name: 'Read', input: {} }
                            ]
                        },
                        uuid: 'old-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(oldCliMessage);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const firstItem = content.data.message.content[0];
                    expect(firstItem.type).toBe('tool_use');
                    if (firstItem.type === 'tool_use') {
                        expect(firstItem.id).toBe('call_old');
                    }
                }
            }
        });
    });

    describe('Codex/Gemini messages use native hyphenated schema (no transformation)', () => {
        it('accepts Codex tool-call messages via codex schema path', () => {
            const codexMessage = {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call',
                        callId: 'codex_1',
                        name: 'Bash',
                        input: { command: 'pwd' },
                        id: 'codex-id-1'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(codexMessage);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'codex' && content.data.type === 'tool-call') {
                    // Codex path keeps hyphenated types as-is
                    expect(content.data.type).toBe('tool-call');
                    expect(content.data.callId).toBe('codex_1');
                }
            }
        });

        it('accepts Codex tool-call-result messages via codex schema path', () => {
            const codexMessage = {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: 'codex_result_1',
                        output: 'command output',
                        id: 'codex-id-2'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(codexMessage);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'codex' && content.data.type === 'tool-call-result') {
                    // Codex path keeps hyphenated types as-is
                    expect(content.data.type).toBe('tool-call-result');
                    expect(content.data.callId).toBe('codex_result_1');
                    expect(content.data.output).toBe('command output');
                }
            }
        });
    });

    describe('Handles unexpected data formats gracefully', () => {
        it('handles tool-call with both callId and id fields (prefers callId)', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool-call',
                                callId: 'primary_id',
                                id: 'secondary_id',  // Both present
                                name: 'Edit',
                                input: {}
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'assistant') {
                    const firstItem = content.data.message.content[0];
                    expect(firstItem.type).toBe('tool_use');
                    if (firstItem.type === 'tool_use') {
                        // Should use callId as the canonical id
                        expect(firstItem.id).toBe('primary_id');
                    }
                }
            }
        });

        it('handles tool-call-result with both output and content fields (prefers output)', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool-call-result',
                                callId: 'call_dual',
                                output: 'primary_output',
                                content: 'secondary_content',  // Both present
                                is_error: false
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'user') {
                    const msgContent = content.data.message.content;
                    if (Array.isArray(msgContent) && msgContent[0].type === 'tool_result') {
                        // Should use output as the canonical content
                        expect(msgContent[0].content).toBe('primary_output');
                    }
                }
            }
        });

        it('handles missing optional is_error field (defaults to false)', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool-call-result',
                                callId: 'call_no_error',
                                output: 'success'
                                // is_error missing
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            expect(result.success).toBe(true);
            if (result.success) {
                const content = result.data.content;
                if (content.type === 'output' && content.data.type === 'user') {
                    const msgContent = content.data.message.content;
                    if (Array.isArray(msgContent) && msgContent[0].type === 'tool_result') {
                        // Should default is_error to false
                        expect(msgContent[0].is_error).toBe(false);
                    }
                }
            }
        });

        it('rejects tool-call missing required callId field', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool-call',
                                // callId missing!
                                name: 'Bash',
                                input: {}
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            // Should fail validation
            expect(result.success).toBe(false);
            if (!result.success) {
                // Verify error mentions missing callId
                const errorString = JSON.stringify(result.error.issues);
                expect(errorString).toContain('callId');
            }
        });

        it('rejects tool_use missing required id field', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool_use',
                                // id missing!
                                name: 'Read',
                                input: {}
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(message);

            // Should fail validation
            expect(result.success).toBe(false);
            if (!result.success) {
                const errorString = JSON.stringify(result.error.issues);
                expect(errorString).toContain('id');
            }
        });
    });

    describe('Integration: Complete message flow scenarios', () => {
        it('handles real Claude SDK assistant message with tool_use', () => {
            const realMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-sonnet-4-5-20250929',
                            content: [
                                { type: 'text', text: 'Let me read that file for you.' },
                                {
                                    type: 'tool_use',
                                    id: 'toolu_01ABC123',
                                    name: 'Read',
                                    input: { file_path: '/Users/test/file.ts' }
                                }
                            ],
                            usage: {
                                input_tokens: 1000,
                                output_tokens: 50
                            }
                        },
                        uuid: 'real-assistant-uuid',
                        parentUuid: null
                    }
                },
                meta: {
                    sentFrom: 'cli'
                }
            };

            const result = RawRecordSchema.safeParse(realMessage);

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.data.role).toBe('agent');
                expect(result.data.content.type).toBe('output');
                if (result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                    const content = result.data.content.data.message.content;
                    expect(content.length).toBe(2);
                    expect(content[0].type).toBe('text');
                    expect(content[1].type).toBe('tool_use');
                    if (content[1].type === 'tool_use') {
                        expect(content[1].id).toBe('toolu_01ABC123');
                    }
                }
            }
        });

        it('handles real user message with tool_result', () => {
            const realMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool_result',
                                tool_use_id: 'toolu_01ABC123',
                                content: 'File contents here...',
                                is_error: false,
                                permissions: {
                                    date: 1736300000000,
                                    result: 'approved',
                                    mode: 'default'
                                }
                            }]
                        },
                        uuid: 'real-user-uuid',
                        parentUuid: 'real-assistant-uuid',
                        isSidechain: false
                    }
                },
                meta: {
                    sentFrom: 'cli'
                }
            };

            const result = RawRecordSchema.safeParse(realMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'user') {
                const content = result.data.content.data.message.content;
                if (Array.isArray(content) && content[0].type === 'tool_result') {
                    expect(content[0].type).toBe('tool_result');
                    expect(content[0].tool_use_id).toBe('toolu_01ABC123');
                    expect(content[0].permissions).toBeDefined();
                }
            }
        });

        it('handles sidechain messages (parent_tool_use_id present)', () => {
            const sidechainMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [
                                { type: 'text', text: 'Sidechain response' }
                            ]
                        },
                        uuid: 'sidechain-uuid',
                        parentUuid: 'parent-uuid',
                        isSidechain: true,
                        parent_tool_use_id: 'toolu_parent'
                    }
                },
                meta: {
                    sentFrom: 'cli'
                }
            };

            const result = RawRecordSchema.safeParse(sidechainMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                expect(result.data.content.data.isSidechain).toBe(true);
                expect(result.data.content.data.parent_tool_use_id).toBe('toolu_parent');
            }
        });
    });

    describe('Unexpected data format robustness', () => {
        it('handles tool-call with extra unknown fields from future API', () => {
            const futureMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-4',
                            content: [{
                                type: 'tool-call',
                                callId: 'future_call',
                                name: 'FutureTool',
                                input: {},
                                // Future API fields
                                priority: 'high',
                                timeout: 30000,
                                metadata: { version: '2.0' }
                            }]
                        },
                        uuid: 'future-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(futureMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                const item: any = result.data.content.data.message.content[0];
                expect(item.type).toBe('tool_use');
                // Unknown fields should be preserved
                expect(item.priority).toBe('high');
                expect(item.timeout).toBe(30000);
                expect(item.metadata).toEqual({ version: '2.0' });
            }
        });

        it('handles empty content array', () => {
            const emptyMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: []  // Empty
                        },
                        uuid: 'empty-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(emptyMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                expect(result.data.content.data.message.content).toEqual([]);
            }
        });

        it('handles string content in user messages (not array)', () => {
            const stringContentMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: 'Plain string message'  // Not an array
                        },
                        uuid: 'string-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(stringContentMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'user') {
                expect(result.data.content.data.message.content).toBe('Plain string message');
            }
        });

        it('handles system messages (no transformation needed)', () => {
            const systemMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'system'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(systemMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output') {
                expect(result.data.content.data.type).toBe('system');
            }
        });

        it('handles summary messages', () => {
            const summaryMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'summary',
                        summary: 'Session summary text'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(summaryMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'summary') {
                expect(result.data.content.data.summary).toBe('Session summary text');
            }
        });

        it('handles event messages (no content transformation)', () => {
            const eventMessage = {
                role: 'agent',
                content: {
                    type: 'event',
                    id: 'event-123',
                    data: {
                        type: 'switch',
                        mode: 'local'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(eventMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'event') {
                expect(result.data.content.data.type).toBe('switch');
                if (result.data.content.data.type === 'switch') {
                    expect(result.data.content.data.mode).toBe('local');
                }
            }
        });

        it('handles user role messages with text content', () => {
            const userMessage = {
                role: 'user',
                content: {
                    type: 'text',
                    text: 'User input message'
                }
            };

            const result = RawRecordSchema.safeParse(userMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.role === 'user') {
                const content = result.data.content;
                expect(content.type).toBe('text');
                // Narrow for the compiler — `expect(...)` doesn't narrow. The assertion above
                // already fails the test if this branch isn't the plain-text variant.
                if (content.type === 'text') {
                    expect(content.text).toBe('User input message');
                }
            }
        });
    });

    describe('Field preservation and edge cases', () => {
        it('preserves permissions object in tool_result', () => {
            const messageWithPermissions = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool_result',
                                tool_use_id: 'perm_call',
                                content: 'result',
                                is_error: false,
                                permissions: {
                                    date: 1736300000000,
                                    result: 'approved',
                                    mode: 'acceptEdits',
                                    allowedTools: ['Read', 'Write'],
                                    decision: 'approved_for_session'
                                }
                            }]
                        },
                        uuid: 'perm-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(messageWithPermissions);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'user') {
                const content = result.data.content.data.message.content;
                if (Array.isArray(content) && content[0].type === 'tool_result') {
                    expect(content[0].permissions).toBeDefined();
                    expect(content[0].permissions?.result).toBe('approved');
                    expect(content[0].permissions?.mode).toBe('acceptEdits');
                    expect(content[0].permissions?.allowedTools).toEqual(['Read', 'Write']);
                }
            }
        });

        it('handles tool_result with array content (text blocks)', () => {
            const messageWithArrayContent = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{
                                type: 'tool_result',
                                tool_use_id: 'array_call',
                                content: [
                                    { type: 'text', text: 'First block' },
                                    { type: 'text', text: 'Second block' }
                                ],
                                is_error: false
                            }]
                        },
                        uuid: 'array-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(messageWithArrayContent);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'user') {
                const content = result.data.content.data.message.content;
                if (Array.isArray(content) && content[0].type === 'tool_result') {
                    expect(Array.isArray(content[0].content)).toBe(true);
                    if (Array.isArray(content[0].content)) {
                        expect(content[0].content.length).toBe(2);
                        expect(content[0].content[0].text).toBe('First block');
                    }
                }
            }
        });

        it('handles metadata fields (uuid, parentUuid, isSidechain, etc.)', () => {
            const messageWithMetadata = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{ type: 'text', text: 'Test' }]
                        },
                        uuid: 'meta-uuid-123',
                        parentUuid: 'parent-uuid-456',
                        isSidechain: true,
                        isCompactSummary: false,
                        isMeta: false
                    }
                }
            };

            const result = RawRecordSchema.safeParse(messageWithMetadata);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output') {
                expect(result.data.content.data.uuid).toBe('meta-uuid-123');
                expect(result.data.content.data.parentUuid).toBe('parent-uuid-456');
                expect(result.data.content.data.isSidechain).toBe(true);
            }
        });
    });

    describe('WOLOG: Cross-agent format handling', () => {
        it('Claude SDK (underscore) passes through unchanged', () => {
            const claudeMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [
                                { type: 'tool_use', id: 'claude_1', name: 'Bash', input: {} }
                            ]
                        },
                        uuid: 'claude-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(claudeMessage);

            expect(result.success).toBe(true);
            // Verify underscore types remain unchanged (idempotent)
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                expect(result.data.content.data.message.content[0].type).toBe('tool_use');
            }
        });

        it('Codex (hyphenated via codex path) uses native schema', () => {
            const codexMessage = {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call',
                        callId: 'codex_tool',
                        name: 'Read',
                        input: {},
                        id: 'codex-msg-id'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(codexMessage);

            expect(result.success).toBe(true);
            // Codex path keeps hyphenated types (no transformation)
            if (result.success && result.data.content.type === 'codex') {
                expect(result.data.content.data.type).toBe('tool-call');
                if (result.data.content.data.type === 'tool-call') {
                    expect(result.data.content.data.callId).toBe('codex_tool');
                }
            }
        });

        it('Gemini (uses codex path) works with hyphenated types', () => {
            // Gemini uses sendCodexMessage() in CLI, so type: 'codex'
            const geminiMessage = {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'message',
                        message: 'Gemini reasoning output'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(geminiMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'codex' && result.data.content.data.type === 'message') {
                expect(result.data.content.data.message).toBe('Gemini reasoning output');
            }
        });

        it('handles hypothetical hyphenated types in output path (defensive)', () => {
            // This tests the defensive nature of the transform
            // If CLI ever sends hyphenated in output path, it should work
            const hypotheticalMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'future-model',
                            content: [{
                                type: 'tool-call',  // Hyphenated in output path
                                callId: 'defensive_test',
                                name: 'NewTool',
                                input: { param: 'value' }
                            }]
                        },
                        uuid: 'defensive-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(hypotheticalMessage);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                // Should transform to tool_use
                const item = result.data.content.data.message.content[0];
                expect(item.type).toBe('tool_use');
                if (item.type === 'tool_use') {
                    expect(item.id).toBe('defensive_test');
                }
            }
        });
    });

    describe('Regression prevention: Ensure existing behavior unchanged', () => {
        it('Zod transform produces same output as old preprocessing for canonical types', () => {
            const canonicalMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [
                                { type: 'text', text: 'Hello' },
                                { type: 'tool_use', id: 'c1', name: 'Read', input: {} }
                            ]
                        },
                        uuid: 'regression-test'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(canonicalMessage);

            expect(result.success).toBe(true);
            // Verify output format matches what old preprocessing would produce
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                const content = result.data.content.data.message.content;
                expect(content[0].type).toBe('text');
                if (content[0].type === 'text') {
                    expect(content[0].text).toBe('Hello');
                }
                expect(content[1].type).toBe('tool_use');
                if (content[1].type === 'tool_use') {
                    expect(content[1].id).toBe('c1');
                    expect(content[1].name).toBe('Read');
                    expect(content[1].input).toEqual({});
                }
            }
        });

        it('Zod transform is idempotent (applying twice produces same result)', () => {
            const message = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [
                                { type: 'tool-call', callId: 'idem_1', name: 'Bash', input: {} }
                            ]
                        },
                        uuid: 'idem-uuid'
                    }
                }
            };

            // Parse once
            const firstResult = RawRecordSchema.safeParse(message);
            expect(firstResult.success).toBe(true);

            // Parse the result again (should be idempotent)
            if (firstResult.success) {
                const secondResult = RawRecordSchema.safeParse(firstResult.data);
                expect(secondResult.success).toBe(true);

                // Results should be identical
                expect(JSON.stringify(secondResult.data)).toBe(JSON.stringify(firstResult.data));
            }
        });

        it('Error messages are preserved (validation still returns clear errors)', () => {
            const invalidMessage = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'invalid-type',
                                data: 'bad'
                            }]
                        },
                        uuid: 'error-test'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(invalidMessage);

            expect(result.success).toBe(false);
            if (!result.success) {
                // Error should be clear and actionable
                expect(result.error.issues.length).toBeGreaterThan(0);
                // Should mention union validation issue
                const errorJson = JSON.stringify(result.error.issues);
                expect(errorJson).toContain('invalid_union');
            }
        });
    });

    describe('Unknown field preservation (WOLOG)', () => {
        it('preserves unknown fields in thinking content via .passthrough()', () => {
            const thinkingWithUnknownFields = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'thinking',
                                thinking: 'Reasoning here',
                                signature: 'EqkCCkYICxgCKkB...',  // Unknown field
                                futureField: 'some_value'       // Unknown field
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(thinkingWithUnknownFields);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                const thinkingContent = result.data.content.data.message.content[0];
                if (thinkingContent.type === 'thinking') {
                    // Verify unknown fields preserved
                    expect((thinkingContent as any).signature).toBe('EqkCCkYICxgCKkB...');
                    expect((thinkingContent as any).futureField).toBe('some_value');
                }
            }
        });

        it('preserves unknown fields in transformed tool-call → tool_use', () => {
            const toolCallWithUnknownFields = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            model: 'claude-3',
                            content: [{
                                type: 'tool-call',
                                callId: 'test-call',
                                name: 'Bash',
                                input: { command: 'ls' },
                                metadata: { timestamp: 123 },  // Unknown field
                                customField: 'custom_value'    // Unknown field
                            }]
                        },
                        uuid: 'test-uuid'
                    }
                }
            };

            const result = RawRecordSchema.safeParse(toolCallWithUnknownFields);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output' && result.data.content.data.type === 'assistant') {
                const toolUseContent = result.data.content.data.message.content[0];
                if (toolUseContent.type === 'tool_use') {
                    // Verify transform preserved unknown fields
                    expect(toolUseContent.id).toBe('test-call');
                    expect((toolUseContent as any).metadata).toEqual({ timestamp: 123 });
                    expect((toolUseContent as any).customField).toBe('custom_value');
                }
            }
        });

        it('preserves CLI metadata fields via .passthrough()', () => {
            const messageWithMetadata = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: { role: 'assistant', model: 'claude-3', content: [] },
                        uuid: 'test-uuid',
                        userType: 'external',      // CLI metadata
                        cwd: '/path/to/project',   // CLI metadata
                        sessionId: 'session-123',  // CLI metadata
                        version: '2.1.1',          // CLI metadata
                        gitBranch: 'main',         // CLI metadata
                        slug: 'test-slug',         // CLI metadata
                        requestId: 'req-123',      // CLI metadata
                        timestamp: '2026-01-09T00:00:00.000Z'  // CLI metadata
                    }
                }
            };

            const result = RawRecordSchema.safeParse(messageWithMetadata);

            expect(result.success).toBe(true);
            if (result.success && result.data.content.type === 'output') {
                // Verify metadata preserved
                expect((result.data.content.data as any).userType).toBe('external');
                expect((result.data.content.data as any).cwd).toBe('/path/to/project');
                expect((result.data.content.data as any).sessionId).toBe('session-123');
            }
        });

        it('END-TO-END: preserves unknown fields through normalizeRawMessage()', () => {
            const messageWithUnknownFields = {
                role: 'agent' as const,
                content: {
                    type: 'output' as const,
                    data: {
                        type: 'assistant' as const,
                        message: {
                            role: 'assistant' as const,
                            model: 'claude-3',
                            content: [
                                {
                                    type: 'thinking' as const,
                                    thinking: 'Extended thinking reasoning',
                                    signature: 'EqkCCkYICxgCKkB...',  // Unknown field from Claude API
                                    customField: 'test_value'          // Unknown field
                                },
                                {
                                    type: 'text' as const,
                                    text: 'Final response',
                                    metadata: { timestamp: 123 }       // Unknown field
                                }
                            ]
                        },
                        uuid: 'wolog-e2e-test',
                        userType: 'external'  // CLI metadata (unknown to schema definition)
                    }
                }
            };

            const normalized = normalizeRawMessage('msg-1', null, Date.now(), messageWithUnknownFields);

            expect(normalized).toBeTruthy();
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content.length).toBe(2);

                // Verify thinking content preserved unknown fields
                const thinkingItem = normalized.content[0];
                expect(thinkingItem.type).toBe('thinking');
                if (thinkingItem.type === 'thinking') {
                    expect(thinkingItem.thinking).toBe('Extended thinking reasoning');
                    expect((thinkingItem as any).signature).toBe('EqkCCkYICxgCKkB...');
                    expect((thinkingItem as any).customField).toBe('test_value');
                }

                // Verify text content preserved unknown fields
                const textItem = normalized.content[1];
                expect(textItem.type).toBe('text');
                if (textItem.type === 'text') {
                    expect(textItem.text).toBe('Final response');
                    expect((textItem as any).metadata).toEqual({ timestamp: 123 });
                }
            }
        });

        it('END-TO-END: preserves unknown fields in transformed tool-call through normalizeRawMessage()', () => {
            const messageWithHyphenatedUnknownFields = {
                role: 'agent' as const,
                content: {
                    type: 'output' as const,
                    data: {
                        type: 'assistant' as const,
                        message: {
                            role: 'assistant' as const,
                            model: 'claude-3',
                            content: [{
                                type: 'tool-call' as const,
                                callId: 'e2e-test-call',
                                name: 'Bash',
                                input: { command: 'ls' },
                                executionMetadata: { server: 'remote' },  // Unknown field
                                timestamp: 1234567890                      // Unknown field
                            }]
                        },
                        uuid: 'wolog-transform-e2e'
                    }
                }
            };

            const normalized = normalizeRawMessage('msg-2', null, Date.now(), messageWithHyphenatedUnknownFields);

            expect(normalized).toBeTruthy();
            if (normalized && normalized.role === 'agent') {
                const toolCallItem = normalized.content[0];
                expect(toolCallItem.type).toBe('tool-call');
                if (toolCallItem.type === 'tool-call') {
                    expect(toolCallItem.id).toBe('e2e-test-call');
                    expect(toolCallItem.name).toBe('Bash');
                    // Verify unknown fields preserved through transformation
                    expect((toolCallItem as any).executionMetadata).toEqual({ server: 'remote' });
                    expect((toolCallItem as any).timestamp).toBe(1234567890);
                }
            }
        });
    });

    describe('Session protocol normalization', () => {
        let originalEnableSessionProtocolSend: string | undefined;
        let originalExpoEnableSessionProtocolSend: string | undefined;

        beforeEach(() => {
            originalEnableSessionProtocolSend = process.env.ENABLE_SESSION_PROTOCOL_SEND;
            originalExpoEnableSessionProtocolSend = process.env.EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND;
            delete process.env.ENABLE_SESSION_PROTOCOL_SEND;
            delete process.env.EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND;
        });

        afterEach(() => {
            if (originalEnableSessionProtocolSend === undefined) {
                delete process.env.ENABLE_SESSION_PROTOCOL_SEND;
            } else {
                process.env.ENABLE_SESSION_PROTOCOL_SEND = originalEnableSessionProtocolSend;
            }
            if (originalExpoEnableSessionProtocolSend === undefined) {
                delete process.env.EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND;
            } else {
                process.env.EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND = originalExpoEnableSessionProtocolSend;
            }
        });

        const base = {
            role: 'agent' as const,
            content: {
                type: 'session' as const,
            }
        };

        it('normalizes text events to agent text content', () => {
            const normalized = normalizeRawMessage('db-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-1',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: { t: 'text', text: 'hello session' }
                    }
                }
            });

            expect(normalized).toBeTruthy();
            expect(normalized?.id).toBe('env-1');
            expect(normalized?.createdAt).toBe(1);
            expect(normalized?.role).toBe('agent');
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content[0]).toMatchObject({
                    type: 'text',
                    text: 'hello session',
                    uuid: 'env-1',
                    parentUUID: null
                });
            }
        });

        it('carries streamed text identity and reset markers on normalized envelopes', () => {
            const normalized = normalizeRawMessage('db-stream-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-stream-1',
                        time: 1,
                        role: 'agent',
                        ev: { t: 'text', text: '', stream: 'stream-abc', reset: true }
                    }
                }
            });

            expect(normalized).toMatchObject({
                id: 'env-stream-1',
                role: 'agent',
                stream: 'stream-abc',
                reset: true,
            });
            expect(normalized?.content).toEqual([
                expect.objectContaining({ type: 'text', text: '' }),
            ]);
        });

        it('normalizes new direct session-role envelope shape', () => {
            const normalized = normalizeRawMessage('db-1-direct', null, 1, {
                role: 'session',
                content: {
                    id: 'env-1-direct',
                    time: 1,
                    role: 'agent',
                    turn: 'turn-1',
                    ev: { t: 'text', text: 'hello direct session envelope' }
                }
            } as any);

            expect(normalized).toBeTruthy();
            expect(normalized?.id).toBe('env-1-direct');
            expect(normalized?.createdAt).toBe(1);
            expect(normalized?.role).toBe('agent');
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content[0]).toMatchObject({
                    type: 'text',
                    text: 'hello direct session envelope',
                    uuid: 'env-1-direct',
                    parentUUID: null
                });
            }
        });

        it('attaches per-inference usage carried on a session envelope', () => {
            const normalized = normalizeRawMessage('db-env-usage', null, 1, {
                role: 'session',
                content: {
                    id: 'env-usage-1',
                    time: 1,
                    role: 'agent',
                    turn: 'turn-1',
                    usage: {
                        input_tokens: 142,
                        output_tokens: 0,
                        cache_read_input_tokens: 128_384,
                        cache_creation_input_tokens: 0,
                        model: 'glm-5.3',
                    },
                    ev: { t: 'text', text: 'tick' }
                }
            } as any);

            expect(normalized?.role).toBe('agent');
            expect(normalized?.usage).toEqual({
                input_tokens: 142,
                cache_read_input_tokens: 128_384,
                cache_creation_input_tokens: 0,
                contextSize: undefined,
                context_window_tokens: undefined,
                cache_creation: undefined,
                model: 'glm-5.3',
            });
        });

        it('attaches context-only usage carried on a session envelope', () => {
            const normalized = normalizeRawMessage('db-env-usage-ctx', null, 1, {
                role: 'session',
                content: {
                    id: 'env-usage-ctx',
                    time: 1,
                    role: 'agent',
                    turn: 'turn-1',
                    usage: {
                        context_size: 14692,
                        context_window_tokens: 1048576,
                    },
                    ev: { t: 'text', text: 'tick' }
                }
            } as any);

            expect(normalized?.role).toBe('agent');
            expect(normalized?.usage).toMatchObject({
                input_tokens: 0,
                contextSize: 14692,
                context_window_tokens: 1048576,
            });
        });

        it('normalizes a configuration envelope to an event row', () => {
            const normalized = normalizeRawMessage('db-config-1', null, 1, {
                role: 'session',
                content: {
                    id: 'config-env-1',
                    time: 1,
                    role: 'agent',
                    ev: {
                        t: 'configuration',
                        changes: [
                            { field: 'model', before: 'Sonnet', after: 'Opus' },
                            { field: 'permissions', before: 'default', after: 'bypassPermissions' },
                        ],
                    },
                }
            } as any);

            expect(normalized?.role).toBe('event');
            expect(normalized?.content).toEqual({
                type: 'configuration',
                changes: [
                    { field: 'model', before: 'Sonnet', after: 'Opus' },
                    { field: 'permissions', before: 'default', after: 'bypassPermissions' },
                ],
            });
        });

        it('normalizes a compaction lifecycle envelope to an event row', () => {
            const normalized = normalizeRawMessage('db-compaction-1', null, 1, {
                role: 'session',
                content: {
                    id: 'compaction-env-1',
                    time: 1,
                    role: 'agent',
                    ev: {
                        t: 'compaction',
                        compactionId: 'compact-1',
                        status: 'completed',
                        trigger: 'automatic',
                        tokensBefore: 249_234,
                        tokensAfter: 5_330,
                        startedAt: 1_000,
                        completedAt: 2_000,
                    },
                }
            } as any);

            expect(normalized?.role).toBe('event');
            expect(normalized?.content).toEqual({
                type: 'compaction',
                compactionId: 'compact-1',
                status: 'completed',
                trigger: 'automatic',
                tokensBefore: 249_234,
                tokensAfter: 5_330,
                startedAt: 1_000,
                completedAt: 2_000,
            });
        });

        it('rejects a compaction envelope that names no compaction', () => {
            const normalized = normalizeRawMessage('db-compaction-bad', null, 1, {
                role: 'session',
                content: {
                    id: 'compaction-env-bad',
                    time: 1,
                    role: 'agent',
                    ev: { t: 'compaction', status: 'running', trigger: 'manual' },
                }
            } as any);

            expect(normalized).toBeNull();
        });

        it('normalizes a safeguard fallback envelope to an event row', () => {
            const normalized = normalizeRawMessage('db-safeguard-1', null, 1, {
                role: 'session',
                content: {
                    id: 'safeguard-env-1',
                    time: 1,
                    role: 'agent',
                    turn: 'turn-1',
                    ev: {
                        t: 'safeguard',
                        kind: 'fallback',
                        originalModel: 'claude-opus-5-5',
                        fallbackModel: 'claude-opus-5',
                        category: 'frontier_llm',
                        explanation: 'This request was blocked.',
                        scope: 'session',
                        detail: "Opus 5.5's safeguards flagged this session.",
                    },
                }
            } as any);

            expect(normalized?.role).toBe('event');
            expect(normalized?.content).toEqual({
                type: 'safeguard',
                kind: 'fallback',
                originalModel: 'claude-opus-5-5',
                fallbackModel: 'claude-opus-5',
                category: 'frontier_llm',
                explanation: 'This request was blocked.',
                scope: 'session',
                detail: "Opus 5.5's safeguards flagged this session.",
            });
        });

        it('leaves optional safeguard fields out of the event row', () => {
            const normalized = normalizeRawMessage('db-safeguard-2', null, 1, {
                role: 'session',
                content: {
                    id: 'safeguard-env-2',
                    time: 1,
                    role: 'agent',
                    ev: {
                        t: 'safeguard',
                        kind: 'stopped',
                        originalModel: 'Opus 5.5',
                        detail: "Opus 5.5's safeguards stopped the response above",
                    },
                }
            } as any);

            expect(normalized?.role).toBe('event');
            expect(normalized?.content).toEqual({
                type: 'safeguard',
                kind: 'stopped',
                originalModel: 'Opus 5.5',
                detail: "Opus 5.5's safeguards stopped the response above",
            });
        });

        it('normalizes thinking text events', () => {
            const normalized = normalizeRawMessage('db-2', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-2',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: { t: 'text', text: 'thinking...', thinking: true }
                    }
                }
            });

            expect(normalized).toBeTruthy();
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content[0]).toMatchObject({
                    type: 'thinking',
                    thinking: 'thinking...',
                    uuid: 'env-2',
                    parentUUID: null
                });
            }
        });

        it('drops modern user session envelopes when send flag is disabled', () => {
            const normalized = normalizeRawMessage('db-modern-user-flag-off-1', null, 1, {
                role: 'session',
                content: {
                    id: 'env-modern-user-flag-off-1',
                    time: 1,
                    role: 'user',
                    ev: { t: 'text', text: 'modern user envelope' }
                }
            } as any);

            expect(normalized).toBeNull();
        });

        it('renders a peer message even when the send flag is off, and marks its origin', () => {
            const normalized = normalizeRawMessage('db-peer-message-1', null, 1, {
                role: 'session',
                content: {
                    id: 'env-peer-message-1',
                    time: 1,
                    role: 'user',
                    origin: 'peer',
                    peerFrom: 'happy-cli',
                    ev: { t: 'text', text: 'run the tests' }
                },
                meta: { sentFrom: 'cli' }
            } as any);

            expect(normalized).toBeTruthy();
            expect(normalized?.role).toBe('user');
            if (normalized && normalized.role === 'user') {
                expect(normalized.content).toEqual({ type: 'text', text: 'run the tests' });
                expect(normalized.meta).toMatchObject({ origin: 'peer', peerFrom: 'happy-cli' });
            }
        });

        it('uses modern user session envelopes for user content when send flag is enabled', () => {
            process.env.ENABLE_SESSION_PROTOCOL_SEND = 'true';

            const normalized = normalizeRawMessage('db-modern-user-flag-on', null, 1, {
                role: 'session',
                content: {
                    id: 'env-modern-user-flag-on',
                    time: 1,
                    role: 'user',
                    ev: { t: 'text', text: 'new user protocol' }
                }
            } as any);

            expect(normalized).toBeTruthy();
            expect(normalized?.role).toBe('user');
            if (normalized && normalized.role === 'user') {
                expect(normalized.content).toEqual({
                    type: 'text',
                    text: 'new user protocol'
                });
            }
        });

        it('renders legacy user text envelopes when send flag is enabled', () => {
            process.env.ENABLE_SESSION_PROTOCOL_SEND = 'true';

            const normalized = normalizeRawMessage('db-user-legacy-flag-on', null, 1, {
                role: 'user',
                content: {
                    type: 'text',
                    text: 'legacy user protocol'
                }
            } as any);

            // The user text is the person's own message. The send flag suppresses duplicate
            // agent streams, not the user record itself.
            expect(normalized).toBeTruthy();
            expect(normalized?.role).toBe('user');
            if (normalized && normalized.role === 'user') {
                expect(normalized.content).toEqual({
                    type: 'text',
                    text: 'legacy user protocol'
                });
            }
        });

        it('normalizes service events to visible agent text', () => {
            const normalized = normalizeRawMessage('db-service-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-service-1',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-service-1',
                        ev: { t: 'service', text: '**Service:** Connection restored' }
                    }
                }
            });

            expect(normalized).toBeTruthy();
            expect(normalized?.role).toBe('agent');
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content[0]).toMatchObject({
                    type: 'text',
                    text: '**Service:** Connection restored',
                    uuid: 'env-service-1',
                    parentUUID: null
                });
            }
        });

        it('normalizes service Error events to agent session events', () => {
            const normalized = normalizeRawMessage('db-service-err', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-service-err',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: { t: 'service', text: 'Error: rate limit exceeded' }
                    }
                }
            });

            expect(normalized).toMatchObject({
                id: 'env-service-err',
                role: 'event',
                content: { type: 'message', message: 'Error: rate limit exceeded' }
            });
        });

        it('normalizes tool-call lifecycle events', () => {
            const start = normalizeRawMessage('db-3', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-3',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: {
                            t: 'tool-call-start',
                            call: 'call-1',
                            name: 'CodexBash',
                            title: 'Run `ls`',
                            description: 'Run command',
                            args: { command: 'ls' }
                        }
                    }
                }
            });
            expect(start).toBeTruthy();
            if (start && start.role === 'agent') {
                expect(start.content[0]).toMatchObject({
                    type: 'tool-call',
                    id: 'call-1',
                    name: 'CodexBash',
                    input: { command: 'ls' }
                });
            }

            const end = normalizeRawMessage('db-4', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-4',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: {
                            t: 'tool-call-end',
                            call: 'call-1'
                        }
                    }
                }
            });
            expect(end).toBeTruthy();
            if (end && end.role === 'agent') {
                expect(end.content[0]).toMatchObject({
                    type: 'tool-result',
                    tool_use_id: 'call-1',
                    content: null,
                    is_error: false
                });
            }
        });

        it('parses a JSON-encoded tool result back into its structured value', () => {
            const structured = { stdout: 'file.txt', exitCode: 0 };

            const objectResult = normalizeRawMessage('db-tool-result-object', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-tool-result-object',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: {
                            t: 'tool-call-end',
                            call: 'call-object',
                            result: structured,
                        },
                    },
                },
            });
            expect(objectResult).toBeTruthy();
            if (objectResult && objectResult.role === 'agent') {
                expect(objectResult.content[0]).toMatchObject({
                    type: 'tool-result',
                    tool_use_id: 'call-object',
                    content: structured,
                });
            }

            const encodedResult = normalizeRawMessage('db-tool-result-json', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-tool-result-json',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: {
                            t: 'tool-call-end',
                            call: 'call-json',
                            result: JSON.stringify(structured),
                            resultEncoding: 'json',
                        },
                    },
                },
            });
            expect(encodedResult).toBeTruthy();
            if (encodedResult && encodedResult.role === 'agent') {
                expect(encodedResult.content[0]).toMatchObject({
                    type: 'tool-result',
                    tool_use_id: 'call-json',
                    content: structured,
                });
            }
        });

        it('keeps a string result when the JSON marker cannot parse', () => {
            const normalized = normalizeRawMessage('db-tool-result-invalid-json', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-tool-result-invalid-json',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        ev: {
                            t: 'tool-call-end',
                            call: 'call-invalid',
                            result: 'not json',
                            resultEncoding: 'json',
                        },
                    },
                },
            });
            expect(normalized).toBeTruthy();
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content[0]).toMatchObject({
                    type: 'tool-result',
                    tool_use_id: 'call-invalid',
                    content: 'not json',
                });
            }
        });

        it('normalizes permission-request events without a turn', () => {
            const normalized = normalizeRawMessage('db-perm-req-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-perm-req-1',
                        time: 1,
                        role: 'agent',
                        ev: {
                            t: 'permission-request',
                            call: 'call-1',
                            tool: 'AskUserQuestion',
                            input: { questions: [] }
                        }
                    }
                }
            });

            expect(normalized).toMatchObject({
                id: 'env-perm-req-1',
                role: 'event',
                content: {
                    type: 'permission-request',
                    call: 'call-1',
                    tool: 'AskUserQuestion',
                    input: { questions: [] }
                }
            });
        });

        it('normalizes permission-result events without a turn', () => {
            const normalized = normalizeRawMessage('db-perm-res-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-perm-res-1',
                        time: 1,
                        role: 'agent',
                        ev: {
                            t: 'permission-result',
                            call: 'call-1',
                            status: 'approved'
                        }
                    }
                }
            });

            expect(normalized).toMatchObject({
                id: 'env-perm-res-1',
                role: 'event',
                content: {
                    type: 'permission-result',
                    call: 'call-1',
                    status: 'approved'
                }
            });
        });

        it('keeps a turnless agent text event rather than dropping the reply', () => {
            // A CLI that began a turn from queued input without announcing the turn start emits
            // these. Dropping them is what made a live session read as silent while its log held
            // the reply; the envelope's own id and time are enough to show it.
            const normalized = normalizeRawMessage('db-noturn-text-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-noturn-text-1',
                        time: 1,
                        role: 'agent',
                        ev: { t: 'text', text: 'no turn' }
                    }
                }
            });

            expect(normalized).not.toBeNull();
            expect(normalized?.role).toBe('agent');
            expect(normalized?.content).toEqual([
                expect.objectContaining({ type: 'text', text: 'no turn' }),
            ]);
        });

        it('keeps turn-start as a boundary and carries the prompt it started from', () => {
            const turnStart = normalizeRawMessage('db-5', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-5',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-5',
                        ev: { t: 'turn-start', prompt: 'app-message-5' }
                    }
                }
            });
            expect(turnStart).toMatchObject({
                id: 'env-5',
                role: 'event',
                content: { type: 'turn-start', turn: 'turn-5', prompt: 'app-message-5' },
            });

            const turnEnd = normalizeRawMessage('db-6', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-6',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-5',
                        ev: { t: 'turn-end', status: 'completed', reason: 'steering' }
                    }
                }
            });
            expect(turnEnd).toMatchObject({
                id: 'env-6',
                role: 'event',
                content: { type: 'ready' },
                meta: { turn: 'turn-5', turnReason: 'steering' },
            });
        });

        it('normalizes a prompt-state update without repeating the user text', () => {
            const state = normalizeRawMessage('db-8', null, 1, {
                role: 'session',
                content: {
                    type: 'session',
                    data: {
                        id: 'env-8',
                        time: 1,
                        role: 'agent',
                        ev: { t: 'prompt-state', prompt: 'app-message-8', state: 'steered' },
                    },
                },
                meta: { echoedMessageId: 'app-message-8' },
            } as any);

            expect(state).toMatchObject({
                role: 'event',
                content: { type: 'prompt-state', prompt: 'app-message-8', state: 'steered' },
                meta: { echoedMessageId: 'app-message-8' },
            });
        });

        it('carries how a user prompt was consumed', () => {
            process.env.ENABLE_SESSION_PROTOCOL_SEND = 'true';
            const queued = normalizeRawMessage('db-7', null, 1, {
                role: 'session',
                content: {
                    type: 'session',
                    data: {
                        id: 'env-7',
                        time: 1,
                        role: 'user',
                        turn: 'turn-5',
                        delivery: 'steer',
                        ev: { t: 'text', text: 'adjust the plan' },
                    },
                },
            });
            expect(queued).toMatchObject({
                role: 'user',
                meta: { turn: 'turn-5', delivery: 'steer' },
            });
        });

        it('passes context_size and context_window_tokens from turn-end usage', () => {
            const turnEnd = normalizeRawMessage('db-6b', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-6b',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-5',
                        ev: {
                            t: 'turn-end',
                            status: 'completed',
                            usage: {
                                context_size: 115000,
                                context_window_tokens: 272000,
                            },
                        },
                    },
                },
            });
            expect(turnEnd).toMatchObject({
                role: 'event',
                content: { type: 'ready' },
                usage: {
                    input_tokens: 0,
                    output_tokens: 0,
                    contextSize: 115000,
                    context_window_tokens: 272000,
                },
            });
        });

        it('normalizes file events with required size and optional image metadata', () => {
            const fileOnly = normalizeRawMessage('db-file-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-file-1',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-file-1',
                        ev: {
                            t: 'file',
                            ref: 'upload-file-1',
                            name: 'report.pdf',
                            size: 1234,
                            mimeType: 'application/pdf'
                        }
                    }
                }
            });

            expect(fileOnly).toBeTruthy();
            if (fileOnly && fileOnly.role === 'agent') {
                expect(fileOnly.content[0]).toMatchObject({
                    type: 'tool-call',
                    name: 'file',
                    input: {
                        ref: 'upload-file-1',
                        name: 'report.pdf',
                        size: 1234,
                        mimeType: 'application/pdf'
                    },
                    description: 'Attached file: report.pdf'
                });
            }

            const imageFile = normalizeRawMessage('db-file-2', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-file-2',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-file-2',
                        ev: {
                            t: 'file',
                            ref: 'upload-file-2',
                            name: 'photo.png',
                            size: 4567,
                            image: {
                                width: 800,
                                height: 600,
                                thumbhash: 'abc'
                            }
                        }
                    }
                }
            });

            expect(imageFile).toBeTruthy();
            if (imageFile && imageFile.role === 'agent') {
                expect(imageFile.content[0]).toMatchObject({
                    type: 'tool-call',
                    name: 'file',
                    input: {
                        ref: 'upload-file-2',
                        name: 'photo.png',
                        size: 4567,
                        image: {
                            width: 800,
                            height: 600,
                            thumbhash: 'abc'
                        }
                    },
                    description: 'Attached image: photo.png (800x600)'
                });
            }
        });

        it('rejects file events without required size', () => {
            const normalized = normalizeRawMessage('db-file-missing-size', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-file-missing-size',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-file-3',
                        ev: {
                            t: 'file',
                            ref: 'upload-file-3',
                            name: 'broken.bin'
                        }
                    }
                }
            } as any);

            expect(normalized).toBeNull();
        });

        it('marks subagent-linked messages as sidechain messages', () => {
            const subagent = createId();
            const normalized = normalizeRawMessage('db-7', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-7',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-2',
                        subagent,
                        ev: { t: 'text', text: 'subagent output' }
                    }
                }
            });

            expect(normalized).toBeTruthy();
            expect(normalized?.isSidechain).toBe(true);
            if (normalized && normalized.role === 'agent') {
                expect(normalized.content[0]).toMatchObject({
                    parentUUID: subagent
                });
            }
        });

        it('carries the writer stamp onto the normalized message', () => {
            const normalized = normalizeRawMessage('db-w-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-w-1',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-w',
                        sid: 'tag-1',
                        site: 'machine-1',
                        n: 4,
                        ev: { t: 'text', text: 'stamped' }
                    }
                }
            } as any);

            expect(normalized?.writer).toEqual({ site: 'machine-1', n: 4 });
        });

        it('leaves the stamp off a record that has none', () => {
            const normalized = normalizeRawMessage('db-w-2', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-w-2',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-w',
                        ev: { t: 'text', text: 'unstamped' }
                    }
                }
            } as any);

            expect(normalized).toBeTruthy();
            expect(normalized?.writer).toBeUndefined();
        });

        it('drops start/stop lifecycle markers', () => {
            const subagent = createId();
            const start = normalizeRawMessage('db-start-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-start-1',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        subagent,
                        ev: { t: 'start', title: 'Research agent' }
                    }
                }
            });
            expect(start).toBeNull();

            const stop = normalizeRawMessage('db-stop-1', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-stop-1',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        subagent,
                        ev: { t: 'stop' }
                    }
                }
            });
            expect(stop).toBeNull();
        });

        it('returns null for non-cuid subagent identifiers', () => {
            const normalized = normalizeRawMessage('db-subagent-invalid', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-subagent-invalid',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-1',
                        subagent: 'toolu_provider_id',
                        ev: { t: 'text', text: 'should be dropped' }
                    }
                }
            } as any);

            expect(normalized).toBeNull();
        });

        it('returns null for malformed session payloads', () => {
            const normalized = normalizeRawMessage('db-8', null, 1, {
                role: 'agent',
                content: {
                    type: 'session',
                    data: {
                        id: 'env-8',
                        time: 1,
                        role: 'agent',
                        ev: {
                            t: 'tool-call-start',
                            call: 'call-1',
                            name: 'Bash'
                        }
                    }
                }
            } as any);

            expect(normalized).toBeNull();
        });

        it('keeps agent session events without turn', () => {
            // Same rule as the turnless-text case above: a missing turn costs grouping, not the
            // message. Permission events were already exempt for the same reason.
            const normalized = normalizeRawMessage('db-9', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-9',
                        time: 1,
                        role: 'agent',
                        ev: { t: 'text', text: 'missing turn' }
                    }
                }
            });

            expect(normalized).not.toBeNull();
            expect(normalized?.role).toBe('agent');
        });

        it('returns null for turn-end session events without status', () => {
            const normalized = normalizeRawMessage('db-10', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-10',
                        time: 1,
                        role: 'agent',
                        turn: 'turn-5',
                        ev: { t: 'turn-end' }
                    }
                }
            } as any);

            expect(normalized).toBeNull();
        });

        it('returns null for service events from user role', () => {
            const normalized = normalizeRawMessage('db-11', null, 1, {
                ...base,
                content: {
                    type: 'session',
                    data: {
                        id: 'env-11',
                        time: 1,
                        role: 'user',
                        ev: { t: 'service', text: 'not allowed' }
                    }
                }
            } as any);

            expect(normalized).toBeNull();
        });
    });
});
