import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiSessionClient } from './apiSession';
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';
import type { Update } from './types';

const {
    mockIo,
    mockAxiosGet,
    mockAxiosPost,
    mockReadFileSync,
    mockWriteFileSync,
    mockBackoff,
    mockDelay
} = vi.hoisted(() => ({
    mockIo: vi.fn(),
    mockAxiosGet: vi.fn(),
    mockAxiosPost: vi.fn(),
    mockReadFileSync: vi.fn(),
    mockWriteFileSync: vi.fn(),
    mockBackoff: vi.fn(async <T>(callback: () => Promise<T>) => {
        let lastError: unknown;
        for (let i = 0; i < 20; i += 1) {
            try {
                return await callback();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }),
    mockDelay: vi.fn(async () => undefined)
}));

vi.mock('node:fs', () => ({
    appendFileSync: vi.fn(),
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    readFileSync: mockReadFileSync,
    writeFileSync: mockWriteFileSync,
}));

vi.mock('socket.io-client', () => ({
    io: mockIo
}));

vi.mock('axios', () => ({
    default: {
        get: mockAxiosGet,
        post: mockAxiosPost
    }
}));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test',
        happyHomeDir: '/tmp/happy-test-home',
    },
    serverHttpsAgent: {},
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn()
    }
}));

vi.mock('@/api/rpc/RpcHandlerManager', () => ({
    RpcHandlerManager: class {
        registerHandler = vi.fn();
        onSocketConnect = vi.fn();
        onSocketDisconnect = vi.fn();
        handleRequest = vi.fn(async () => '');
    }
}));

vi.mock('@/modules/common/registerCommonHandlers', () => ({
    registerCommonHandlers: vi.fn()
}));

vi.mock('@/utils/time', () => ({
    backoff: mockBackoff,
    delay: mockDelay
}));

const { mockForwardToDaemon } = vi.hoisted(() => ({ mockForwardToDaemon: vi.fn() }));
vi.mock('@/daemon/unixSocketClient', () => ({
    forwardSessionEventToDaemon: mockForwardToDaemon,
}));

type SocketHandler = (...args: any[]) => void;
type SocketHandlers = Record<string, SocketHandler[]>;

function makeSession() {
    return {
        id: 'test-session-id',
        tag: 'test-session-tag',
        site: 'test-machine-id',
        seq: 0,
        metadata: {
            path: '/tmp',
            host: 'localhost',
            homeDir: '/home/user',
            happyHomeDir: '/home/user/.happy',
            happyLibDir: '/home/user/.happy/lib',
            happyToolsDir: '/home/user/.happy/tools'
        },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy' as const
    };
}

function encryptContent(session: ReturnType<typeof makeSession>, content: unknown): string {
    return encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, content));
}

function createNewMessageUpdate(seq: number, encryptedContent: string): Update {
    return {
        id: `upd-${seq}`,
        seq,
        createdAt: Date.now(),
        body: {
            t: 'new-message',
            sid: 'test-session-id',
            message: {
                id: `msg-${seq}`,
                seq,
                localId: null,
                content: {
                    t: 'encrypted',
                    c: encryptedContent
                },
                createdAt: Date.now(),
                updatedAt: Date.now(),
            }
        }
    };
}

async function waitForCheck(check: () => void, timeoutMs = 2000) {
    const startedAt = Date.now();
    let lastError: unknown;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            check();
            return;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }
    throw lastError;
}

function makeEmptyFetchResponse() {
    return {
        data: {
            messages: [],
            hasMore: false
        }
    };
}

async function clearInitialFetch() {
    await waitForCheck(() => {
        expect(mockAxiosGet).toHaveBeenCalled();
    });
    mockAxiosGet.mockClear();
}

describe('ApiSessionClient v3 messages API migration', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;
    let session: ReturnType<typeof makeSession>;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        socketHandlers = {};
        session = makeSession();
        delete process.env.ENABLE_SESSION_PROTOCOL_SEND;
        mockAxiosGet.mockResolvedValue(makeEmptyFetchResponse());

        mockSocket = {
            connected: true,
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async () => ({ result: 'error' })),
            volatile: {
                emit: vi.fn()
            },
            close: vi.fn()
        };

        mockIo.mockReturnValue(mockSocket);
    });

    afterEach(() => {
        delete process.env.ENABLE_SESSION_PROTOCOL_SEND;
        vi.restoreAllMocks();
    });

    it('honors initialLastSeq below server session.seq for daemon wake catch-up', () => {
        const client = new ApiSessionClient('fake-token', { ...session, seq: 12 }, true, { initialLastSeq: 10 });
        expect((client as any).lastSeq).toBe(10);
    });

    it('ignores initialLastSeq=0 when server session already has history', () => {
        const client = new ApiSessionClient('fake-token', { ...session, seq: 2613 }, true, { initialLastSeq: 0 });
        expect((client as any).lastSeq).toBe(2613);
    });

    it('registers core socket handlers and connects', () => {
        new ApiSessionClient('fake-token', session);

        expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('disconnect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('update', expect.any(Function));
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('queues codex message to v3 outbox, sends once, and drains outbox', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        localId: 'local-1',
                        createdAt: 1,
                        updatedAt: 1
                    }
                ]
            }
        });

        client.sendCodexMessage({ type: 'delta', text: 'hello' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);
        expect(typeof payload.messages[0].localId).toBe('string');
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastSeq).toBe(1);

        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'delta', text: 'hello' },
                // Legacy records carry no envelope, so the writer identity rides in `content`.
                sid: 'test-session-tag',
                site: 'test-machine-id',
                n: 0,
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('accumulates multiple pending outbox messages into one follow-up batch', async () => {
        const client = new ApiSessionClient('fake-token', session);

        type PostResponse = {
            data: {
                messages: Array<{ id: string; seq: number; localId: string; createdAt: number; updatedAt: number }>;
            };
        };
        let resolveFirstPost!: (value: PostResponse) => void;
        mockAxiosPost
            .mockImplementationOnce(() => new Promise<PostResponse>((resolve) => {
                resolveFirstPost = resolve;
            }))
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        { id: 'msg-2', seq: 2, localId: 'local-2', createdAt: 2, updatedAt: 2 },
                        { id: 'msg-3', seq: 3, localId: 'local-3', createdAt: 3, updatedAt: 3 }
                    ]
                }
            });

        client.sendCodexMessage({ type: 'first' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        client.sendCodexMessage({ type: 'second' });
        client.sendCodexMessage({ type: 'third' });

        resolveFirstPost({
            data: {
                messages: [
                    { id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }
                ]
            }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload.messages).toHaveLength(2);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastSeq).toBe(3);
    });

    it('retries failed POST and succeeds without dropping queued messages', async () => {
        const client = new ApiSessionClient('fake-token', session);

        mockAxiosPost
            .mockRejectedValueOnce(new Error('network down'))
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        { id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }
                    ]
                }
            });

        client.sendCodexMessage({ type: 'retry-me' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastSeq).toBe(1);
    });

    it('sends claude user text as modern session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendClaudeSessionMessage({
            type: 'user',
            message: { content: 'hi there' },
            isSidechain: false,
            isMeta: false
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: {
                    t: 'text',
                    text: 'hi there'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionUser as any).content.time).toBe('number');
    });

    it('sends session protocol messages through enqueueMessage with session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        const envelope = {
            id: 'env-1',
            time: 1000,
            role: 'agent' as const,
            turn: 'turn-1',
            ev: { t: 'text' as const, text: 'hello from session protocol' }
        };
        client.sendSessionProtocolMessage(envelope);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'session',
            // Writer identity and the monotonic writer counter are stamped before encryption.
            content: { ...envelope, sid: 'test-session-tag', site: 'test-machine-id', n: 0 },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('stamps writer identity onto lifecycle envelopes at content.data', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionLifecycleEnvelope({
            id: 'env-lifecycle',
            time: 2000,
            role: 'agent',
            ev: { t: 'text', text: 'lifecycle' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        // This path wraps the envelope as content.data — assert the nested location explicitly,
        // since it is the shape most likely to be missed by a future refactor.
        expect(decrypted.content.data.sid).toBe('test-session-tag');
        expect(decrypted.content.data.site).toBe('test-machine-id');
    });

    it('omits site when the session carries no writer site', async () => {
        const client = new ApiSessionClient('fake-token', { ...session, site: undefined });
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-no-site',
            time: 3000,
            role: 'agent',
            ev: { t: 'text', text: 'no site' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted.content.sid).toBe('test-session-tag');
        // Conditional spread: an absent site must not produce an own key.
        expect('site' in decrypted.content).toBe(false);
    });

    it('sends only modern payload for user session envelopes', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-user-1',
            time: 1001,
            role: 'user',
            ev: { t: 'text', text: 'shadow this' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                id: 'env-user-1',
                time: 1001,
                role: 'user',
                ev: { t: 'text', text: 'shadow this' }
            }
        });
    });

    it('sends modern session envelope for user text even when ENABLE_SESSION_PROTOCOL_SEND is set', async () => {
        process.env.ENABLE_SESSION_PROTOCOL_SEND = 'true';

        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-user-flag-on-1',
            time: 1002,
            role: 'user',
            ev: { t: 'text', text: 'session only' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionOnly = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(sessionOnly).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: { t: 'text', text: 'session only' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionOnly as any).content.time).toBe('number');
    });

    it('sends ACP agent messages through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'hi'
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'acp',
                provider: 'codex',
                data: {
                    type: 'message',
                    message: 'hi'
                },
                sid: 'test-session-tag',
                site: 'test-machine-id',
                n: 0,
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('sends session events through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionEvent({ type: 'ready' }, 'event-1');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                id: 'event-1',
                type: 'event',
                data: {
                    type: 'ready'
                },
                sid: 'test-session-tag',
                site: 'test-machine-id',
                n: 0,
            }
        });
    });

    /**
     * The reader's contract, executed rather than described: whichever record shape a client
     * sends, the writer identity is reachable and the counter is contiguous across all of them.
     * A reader that gap-detects over `n` needs both halves of that to hold.
     */
    it('carries a readable writer identity on every record shape', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockResolvedValue({
            data: {
                messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }]
            }
        });

        client.sendSessionProtocolMessage({
            id: 'env-protocol',
            time: 1000,
            role: 'agent',
            ev: { t: 'text', text: 'protocol' }
        });
        client.sendSessionLifecycleEnvelope({
            id: 'env-lifecycle',
            time: 2000,
            role: 'agent',
            ev: { t: 'text', text: 'lifecycle' }
        });
        client.sendSessionEvent({ type: 'ready' }, 'event-1');
        client.sendCursorMessage({ type: 'delta', text: 'cursor' });

        await waitForCheck(() => {
            expect((client as any).pendingOutbox).toHaveLength(0);
            expect(mockAxiosPost).toHaveBeenCalled();
        });

        const records = mockAxiosPost.mock.calls
            .flatMap((call) => call[1].messages)
            .map((m: { content: string }) => decrypt(
                session.encryptionKey,
                session.encryptionVariant,
                decodeBase64(m.content)
            ) as { role: string; content: any });

        expect(records).toHaveLength(4);

        // Session records nest the envelope (`data` for lifecycle); legacy records carry the
        // identity in `content` itself, since there is no envelope there.
        const identityOf = (record: { role: string; content: any }) =>
            record.role === 'session' ? (record.content.data ?? record.content) : record.content;

        const identities = records.map(identityOf);
        expect(identities.map((i) => i.sid)).toEqual(Array(4).fill('test-session-tag'));
        expect(identities.map((i) => i.site)).toEqual(Array(4).fill('test-machine-id'));
        expect(identities.map((i) => i.n)).toEqual([0, 1, 2, 3]);
    });

    it('fetchMessages uses after_seq=0 initially and routes user messages to callback', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        const userMessage = {
            role: 'user',
            content: {
                type: 'text',
                text: 'from fetch'
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, userMessage)
                        },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][0]).toBe('https://server.test/v3/sessions/test-session-id/messages');
        expect(mockAxiosGet.mock.calls[0][1].params).toEqual({
            after_seq: 0,
            limit: 100
        });
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect((client as any).lastSeq).toBe(1);
    });

    it('fetchMessages normalizes A2A parts into hidden trigger messages', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        const a2aMessage = {
            role: 'user',
            localKey: 'msg-a2a-1',
            parts: [
                { type: 'text', text: 'hello' },
                { type: 'text', text: 'world' }
            ]
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, a2aMessage)
                        },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(expect.objectContaining({
            role: 'user',
            content: { type: 'text', text: 'hello\nworld' },
            meta: expect.objectContaining({ origin: 'a2a', a2aTrigger: true })
        }));
        expect(client.getA2AInbox().messages).toHaveLength(0);
    });

    it('fetchMessages records A2A trigger snapshot messages in the inbox without routing them', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        const a2aMessage = {
            role: 'user',
            localKey: 'a2a-local-key-1',
            content: {
                type: 'text',
                text: 'A2A inbox (1 unread). Snapshot: /tmp/a2a.json',
            },
            meta: {
                origin: 'a2a',
                a2aTrigger: true,
            },
            a2aInboxMessage: {
                title: 'Inbox item',
                text: 'hello from another agent',
                createdAt: 1000,
            },
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-2',
                        seq: 2,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, a2aMessage)
                        },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        // The trigger is an internal CLI notification: it fills the inbox and the
        // inbox turn controller picks it up. It is not a user turn injected mid-run.
        expect(onUserMessage).not.toHaveBeenCalled();
        expect(client.getA2AInbox().messages).toEqual([
            expect.objectContaining({
                id: 'a2a-local-key-1',
                title: 'Inbox item',
                text: 'hello from another agent',
                readAt: null,
            }),
        ]);
    });

    it('fetchMessages stores A2A session text envelopes in inbox without routing a visible message', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        const a2aSessionEnvelope = {
            role: 'session',
            content: {
                id: 'env-1',
                time: 1000,
                role: 'agent',
                turn: 'turn-1',
                subagent: 'card-1',
                ev: {
                    t: 'text',
                    text: 'hello from session envelope'
                }
            },
            meta: {
                sentFrom: 'cli',
                origin: 'a2a'
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-session-a2a',
                        seq: 2,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, a2aSessionEnvelope)
                        },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).not.toHaveBeenCalled();
        expect(client.getA2AInbox().messages).toEqual([
            expect.objectContaining({
                id: 'env-1',
                text: 'hello from session envelope',
                readAt: null,
            }),
        ]);
    });

    it('deduplicates A2A session text envelopes seen from socket and HTTP fetch without emitting a user message', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        const a2aSessionEnvelope = {
            role: 'session',
            content: {
                id: 'same-envelope-id',
                time: 1000,
                role: 'agent',
                turn: 'turn-1',
                subagent: 'card-1',
                ev: {
                    t: 'text',
                    text: 'dedupe me'
                }
            },
            meta: {
                sentFrom: 'cli',
                origin: 'a2a'
            }
        };

        (client as any).routeIncomingMessage(a2aSessionEnvelope);

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-session-a2a',
                        seq: 2,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, a2aSessionEnvelope)
                        },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).not.toHaveBeenCalled();
    });

    it('records A2A inbox messages and read markers through the public API', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();

        client.recordA2AMessage({
            id: 'inbox-1',
            text: 'original a2a text',
            title: 'Inbox item',
            createdAt: 1234,
        });

        expect(client.getA2AInbox().messages).toEqual([
            expect.objectContaining({
                id: 'inbox-1',
                title: 'Inbox item',
                text: 'original a2a text',
                createdAt: 1234,
                readAt: null,
            }),
        ]);

        client.markA2AMessageRead('inbox-1');

        expect(client.getA2AInbox().messages).toEqual([]);
    });

    it('fetchMessages uses incremental cursor and paginates while hasMore is true', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        (client as any).lastSeq = 2;

        const message3 = {
            role: 'user',
            content: { type: 'text', text: 'm3' }
        };
        const message4 = {
            role: 'user',
            content: { type: 'text', text: 'm4' }
        };

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-3',
                            seq: 3,
                            content: { t: 'encrypted', c: encryptContent(session, message3) },
                            localId: null,
                            createdAt: 3000,
                            updatedAt: 3000
                        }
                    ],
                    hasMore: true
                }
            })
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-4',
                            seq: 4,
                            content: { t: 'encrypted', c: encryptContent(session, message4) },
                            localId: null,
                            createdAt: 4000,
                            updatedAt: 4000
                        }
                    ],
                    hasMore: false
                }
            });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(3);
        expect(onUserMessage).toHaveBeenCalledTimes(2);
        expect((client as any).lastSeq).toBe(4);
    });

    it('fetchMessages stops pagination when hasMore is true but seq cursor does not advance', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        (client as any).lastSeq = 2;

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [],
                    hasMore: true
                }
            })
            .mockRejectedValueOnce(new Error('should not request another page when cursor is stalled'));

        await expect((client as any).fetchMessages()).resolves.toBeUndefined();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect((client as any).lastSeq).toBe(2);
    });

    it('routes non-user fetched messages through EventEmitter message event', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        const onMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.on('message', onMessage);
        await clearInitialFetch();

        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'user text' }
        };
        const agentMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: { answer: 'agent response' }
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, userMessage) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    },
                    {
                        id: 'msg-2',
                        seq: 2,
                        content: { t: 'encrypted', c: encryptContent(session, agentMessage) },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(onMessage).toHaveBeenCalledWith(agentMessage);
    });

    it('applies consecutive new-message updates directly (fast path)', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        await clearInitialFetch();

        (client as any).lastSeq = 1;
        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'fast-path' }
        };

        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, userMessage)));

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect((client as any).lastSeq).toBe(2);
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('invalidates receive sync and fetches on seq gap', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        (client as any).lastSeq = 1;

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(3, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'gap' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(1);
    });

    it('invalidates receive sync on first message when lastSeq is 0', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'first' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
    });

    it('ignores duplicate and stale socket notifications without HTTP fetch', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        (client as any).lastSeq = 5;

        const getCallsBefore = mockAxiosGet.mock.calls.length;

        emitSocketEvent('update', createNewMessageUpdate(5, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'duplicate' }
        })));
        emitSocketEvent('update', createNewMessageUpdate(4, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'stale' }
        })));

        await new Promise((r) => setTimeout(r, 50));
        expect(mockAxiosGet.mock.calls.length).toBe(getCallsBefore);
    });

    it('updates lastSeq after successful outbox flush and never moves it backward', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastSeq = 10;

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-9', seq: 9, localId: 'l9', createdAt: 9, updatedAt: 9 }]
            }
        });

        client.sendCodexMessage({ type: 'older' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });
        expect((client as any).lastSeq).toBe(10);

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-11', seq: 11, localId: 'l11', createdAt: 11, updatedAt: 11 }]
            }
        });

        client.sendCodexMessage({ type: 'newer' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });
        expect((client as any).lastSeq).toBe(11);
    });

    it('flushOutbox tolerates missing response.data.messages and keeps lastSeq unchanged', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastSeq = 7;

        mockAxiosPost.mockResolvedValueOnce({
            data: {}
        });

        client.sendCodexMessage({ type: 'no-messages-field' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        expect((client as any).lastSeq).toBe(7);
        expect((client as any).pendingOutbox).toHaveLength(0);
    });

    it('triggers receive catch-up fetch on socket reconnect', async () => {
        new ApiSessionClient('fake-token', session);
        await clearInitialFetch();

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('connect');

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
    });

    it('stops send and receive sync loops on close', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        mockAxiosPost.mockClear();
        await client.close();

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });
        mockAxiosPost.mockResolvedValue({
            data: {
                messages: []
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'after-close' }
        })));
        client.sendCodexMessage({ type: 'after-close-send' });

        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(mockSocket.close).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(mockAxiosPost).not.toHaveBeenCalled();
    });

    it('prefers WS outbox flush after socket connect (official server, no ack)', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        emitSocketEvent('connect');

        client.sendCodexMessage({ type: 'ws-first' });
        await waitForCheck(() => {
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        expect(mockSocket.emit).toHaveBeenCalledWith('message', expect.objectContaining({
            sid: session.id,
            localId: expect.any(String),
        }));
        expect(mockAxiosPost).not.toHaveBeenCalled();
        expect(client.getOutboundTransportMode()).toBe('ws');
    });

    it('falls back to HTTP for remainder when WS disconnects mid-batch', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        emitSocketEvent('connect');

        let emitCount = 0;
        mockSocket.emit.mockImplementation(() => {
            emitCount += 1;
            if (emitCount >= 1) {
                mockSocket.connected = false;
                emitSocketEvent('disconnect', 'transport close');
            }
        });

        client.sendCodexMessage({ type: 'first-via-ws' });
        client.sendCodexMessage({ type: 'second-via-http' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });
        expect(client.getOutboundTransportMode()).toBe('http');
        expect((client as any).pendingOutbox).toHaveLength(0);

        const httpBody = mockAxiosPost.mock.calls[0]?.[1] as { messages?: Array<{ localId: string }> };
        expect(httpBody.messages).toHaveLength(1);
        expect(httpBody.messages?.[0]?.localId).not.toBe(
            mockSocket.emit.mock.calls[0]?.[1]?.localId,
        );
    });

    it('switches back to WS outbound after reconnect when backoff expires', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        emitSocketEvent('connect');
        mockSocket.connected = false;
        emitSocketEvent('disconnect', 'transport close');
        expect(client.getOutboundTransportMode()).toBe('http');

        mockSocket.connected = true;
        (client as any).wsOutboundBackoffUntil = 0;
        emitSocketEvent('connect');
        expect(client.getOutboundTransportMode()).toBe('ws');

        mockAxiosPost.mockClear();
        client.sendCodexMessage({ type: 'ws-after-reconnect' });
        await waitForCheck(() => {
            expect((client as any).pendingOutbox).toHaveLength(0);
        });
        expect(mockSocket.emit).toHaveBeenCalledWith('message', expect.objectContaining({ sid: session.id }));
        expect(mockAxiosPost).not.toHaveBeenCalled();
    });

    it('forces HTTP outbound while socket is disconnected', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await clearInitialFetch();
        emitSocketEvent('connect');
        mockSocket.connected = false;
        emitSocketEvent('disconnect', 'transport close');

        client.sendCodexMessage({ type: 'while-offline' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });
        expect(client.getOutboundTransportMode()).toBe('http');
    });
});

describe('lazy tool results', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockAxiosGet.mockResolvedValue(makeEmptyFetchResponse());
        mockIo.mockReturnValue({
            connected: true,
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async () => ({ result: 'error' })),
            volatile: { emit: vi.fn() },
            close: vi.fn(),
        });
    });

    const makeClient = () => new ApiSessionClient('fake-token', makeSession()) as any;

    const start = (call: string, name: string) => ({
        id: `start-${call}`, time: 0, role: 'agent' as const,
        ev: { t: 'tool-call-start', call, name, args: {} },
    }) as any;

    const end = (call: string, result: unknown) => ({
        id: `end-${call}`, time: 0, role: 'agent' as const,
        ev: { t: 'tool-call-end', call, result },
    }) as any;

    it('truncates a command result and remembers the tool that produced it', () => {
        const client = makeClient();
        const stdout = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');

        const name = client.noteToolEnvelope(start('c1', 'Bash').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('c1', {
            stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
        }), name);

        expect(encoded.ev.result._lazyResult).toBe(true);
        // The preview is bounded by lines and by characters; the full output is on disk.
        expect(encoded.ev.result.stdout.split('\n').filter(Boolean).length).toBeLessThanOrEqual(15);
        expect(encoded.ev.result.stdout.length).toBeLessThan(stdout.length);
    });

    it('bounds a single-line result by characters, which a line limit cannot', () => {
        const client = makeClient();
        const stdout = 'x'.repeat(10_000);

        const name = client.noteToolEnvelope(start('c2', 'Bash').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('c2', {
            stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
        }), name);

        expect(encoded.ev.result.stdout.length).toBeLessThanOrEqual(2_000);
        expect(encoded.ev.result._lazyResult).toBe(true);
    });

    it('previews a file read, whose content sits inside a wrapper', () => {
        const client = makeClient();
        const content = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');

        const name = client.noteToolEnvelope(start('r1', 'Read').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('r1', {
            type: 'text',
            file: { filePath: '/x', content, numLines: 300, startLine: 1, totalLines: 300 },
        }), name);

        // The same rule as a command's output: the detail view is what asks for the file.
        expect(encoded.ev.result._lazyResult).toBe(true);
        expect(encoded.ev.result.file.content.length).toBeLessThan(content.length);
        expect(encoded.ev.result.file.filePath).toBe('/x');
    });

    it('leaves a result the App draws whole alone', () => {
        const client = makeClient();
        const result = { filePath: '/x', oldString: 'a', newString: 'b' };

        const name = client.noteToolEnvelope(start('c3', 'Edit').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('c3', result), name);

        expect(encoded.ev.result).toBe(result);
    });

    it('bounds a large result from a tool no map names', () => {
        const client = makeClient();
        const content = 'x'.repeat(20_000);

        const name = client.noteToolEnvelope(start('g1', 'WebFetch').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('g1', {
            url: 'https://example.test',
            content,
        }), name);

        expect(encoded.ev.result._lazyResult).toBe(true);
        expect(encoded.ev.result.content.length).toBeLessThanOrEqual(2_000);
        expect(encoded.ev.result.url).toBe('https://example.test');
    });

    it('keeps a wrapped large result preview inside the wrapper', () => {
        const client = makeClient();
        const output = { stdout: 'line\n'.repeat(5_000), exitCode: 0 };

        const name = client.noteToolEnvelope(start('g3', 'McpTool').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('g3', { success: output }), name);

        expect(encoded.ev.result.success._lazyResult).toBe(true);
        expect(encoded.ev.result.success.stdout.length).toBeLessThan(output.stdout.length);
        expect(encoded.ev.result.success.exitCode).toBe(0);
    });

    it('persists the full generic result, which is what the detail view fetches', () => {
        const client = makeClient();
        const content = 'x'.repeat(20_000);

        const name = client.noteToolEnvelope(start('g2', 'WebFetch').ev);
        client.maybeLazyEncodeToolResult(end('g2', { content }), name);

        const written = mockWriteFileSync.mock.calls.find(([path]) =>
            String(path).endsWith('g2_result.json'));
        expect(written).toBeDefined();
        expect(JSON.parse(String(written![1]))).toEqual({ content });
        expect(written![2]).toBe('utf8');
    });

    it('caps a long array in a large result', () => {
        const client = makeClient();
        const items = Array.from({ length: 1_000 }, (_, index) => ({ index }));

        const name = client.noteToolEnvelope(start('g4', 'ListItems').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('g4', { items, total: 1_000 }), name);

        expect(encoded.ev.result._lazyResult).toBe(true);
        expect(encoded.ev.result.items).toHaveLength(100);
        expect(encoded.ev.result.total).toBe(1_000);
    });

    it('presses a payload made of many medium strings below the bound', () => {
        const client = makeClient();
        const payload = Object.fromEntries(
            Array.from({ length: 80 }, (_, index) => [`field${index}`, 'z'.repeat(300)]),
        );

        const name = client.noteToolEnvelope(start('g5', 'McpList').ev);
        const encoded = client.maybeLazyEncodeToolResult(end('g5', payload), name);

        expect(encoded.ev.result._lazyResult).toBe(true);
        expect(JSON.stringify(encoded.ev.result).length).toBeLessThan(JSON.stringify(payload).length);
    });

    it('bounds a large argument from a tool no map names', () => {
        const client = makeClient();
        const content = 'y'.repeat(20_000);
        const envelope = {
            id: 'start-w1',
            time: 0,
            role: 'agent' as const,
            ev: { t: 'tool-call-start', call: 'w1', name: 'Write', args: { file_path: '/x', content } },
        } as any;

        const encoded = client.maybeLazyEncodeEnvelope(envelope);

        expect(encoded.ev.args._lazy).toBe(true);
        expect(encoded.ev.args.content.length).toBeLessThan(content.length);
        expect(encoded.ev.args.file_path).toBe('/x');
    });
});

describe('session presence', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockAxiosGet.mockResolvedValue(makeEmptyFetchResponse());
        mockIo.mockReturnValue({
            connected: true,
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async () => ({ result: 'error' })),
            volatile: { emit: vi.fn() },
            close: vi.fn(),
        });
    });

    it('sends on a transition and mirrors it to the machine, so LAN readers see "thinking"', () => {
        const client = new ApiSessionClient('fake-token', makeSession());

        expect(client.setThinking(true)).toBe(true);

        // The server hears this over its socket; the machine's own readers have no server to hear
        // it from. Same payload, one extra hop.
        expect(mockForwardToDaemon).toHaveBeenCalledWith(
            expect.objectContaining({ t: 'session-alive', thinking: true, sid: 'test-session-id' }),
        );
        expect(client.getPresence().thinking).toBe(true);
        expect(client.getPresence().thinkingAt).toBeGreaterThan(0);
    });

    it('sends nothing when the state did not change', () => {
        const client = new ApiSessionClient('fake-token', makeSession());

        expect(client.setThinking(false)).toBe(false);
        expect(client.setThinking(false)).toBe(false);

        // State changes are the only thing that transmits immediately.
        expect(mockForwardToDaemon).not.toHaveBeenCalled();
    });

    it('keeps only the server liveness floor, once a minute', () => {
        vi.useFakeTimers();
        try {
            new ApiSessionClient('fake-token', makeSession());
            mockForwardToDaemon.mockClear();

            vi.advanceTimersByTime(59_000);
            expect(mockForwardToDaemon).not.toHaveBeenCalled();

            vi.advanceTimersByTime(1_000);
            // The server expires a session after ten minutes without a heartbeat; one minute is
            // the floor it needs, not the two-second chatter the loop refactor introduced.
            expect(mockForwardToDaemon).toHaveBeenCalledTimes(1);
            expect(mockForwardToDaemon).toHaveBeenCalledWith(
                expect.objectContaining({ t: 'session-alive', sid: 'test-session-id' }),
            );
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('metadata without the server channel', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;
    let session: ReturnType<typeof makeSession>;

    beforeEach(() => {
        vi.clearAllMocks();
        socketHandlers = {};
        session = makeSession();
        mockAxiosGet.mockResolvedValue(makeEmptyFetchResponse());

        mockSocket = {
            connected: false,
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async () => ({ result: 'error' })),
            volatile: {
                emit: vi.fn()
            },
            close: vi.fn()
        };

        mockIo.mockReturnValue(mockSocket);
    });

    it('applies and mirrors a write while the server is unreachable', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockForwardToDaemon.mockClear();

        await client.updateMetadata((metadata) => ({ ...metadata, currentModelCode: 'claude-sonnet-5-5' }));

        // The session's own view moves at once; no channel was asked first.
        expect(client.getMetadata()?.currentModelCode).toBe('claude-sonnet-5-5');

        // And the daemon has it, at the version the server last acknowledged.
        const mirror = mockForwardToDaemon.mock.calls.find(([event]) => event.t === 'update-session')?.[0];
        expect(mirror).toMatchObject({ t: 'update-session', id: 'test-session-id' });
        expect(mirror.metadata.version).toBe(0);
        const mirrored = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(mirror.metadata.value)
        );
        expect(mirrored.currentModelCode).toBe('claude-sonnet-5-5');
    });

    it('keeps the process expected status when unrelated metadata changes before the first server push', async () => {
        const serverRecord = {
            ...session.metadata,
            expectedStatus: 'offline' as const,
            expectedStatusSince: 100,
        };
        const client = new ApiSessionClient('fake-token', {
            ...session,
            metadata: serverRecord,
            requestedMetadata: {
                ...session.metadata,
                expectedStatus: 'online' as const,
                expectedStatusSince: 200,
            },
        });

        await client.updateMetadata((metadata) => ({ ...metadata, version: '0.14.0-test' }));

        expect((client as any).requestedMetadata).toMatchObject({
            expectedStatus: 'online',
            expectedStatusSince: 200,
        });
    });

    it('updates the requested expected status when a process transition changes it', async () => {
        const client = new ApiSessionClient('fake-token', {
            ...session,
            metadata: {
                ...session.metadata,
                expectedStatus: 'online' as const,
                expectedStatusSince: 200,
            },
            requestedMetadata: {
                ...session.metadata,
                expectedStatus: 'online' as const,
                expectedStatusSince: 200,
            },
        });

        await client.updateMetadata((metadata) => ({
            ...metadata,
            expectedStatus: 'offline' as const,
            expectedStatusSince: 300,
        }));

        expect((client as any).requestedMetadata).toMatchObject({
            expectedStatus: 'offline',
            expectedStatusSince: 300,
        });
    });

    it('mirrors the acknowledged version once the background write lands', async () => {
        mockSocket.connected = true;
        const acknowledged = { ...session.metadata, currentModelCode: 'acknowledged' };
        const acknowledgedCiphertext = encryptContent(session, acknowledged);
        mockSocket.emitWithAck.mockImplementation(async (event: string) => {
            if (event === 'update-metadata') {
                return { result: 'success', version: 7, metadata: acknowledgedCiphertext };
            }
            return { result: 'error' };
        });

        const client = new ApiSessionClient('fake-token', session);
        mockForwardToDaemon.mockClear();

        await client.updateMetadata((metadata) => ({ ...metadata, currentModelCode: 'acknowledged' }));

        await waitForCheck(() => {
            expect(mockForwardToDaemon).toHaveBeenCalledWith(expect.objectContaining({
                t: 'update-session',
                id: 'test-session-id',
                metadata: expect.objectContaining({ version: 7 }),
            }));
        });
        expect((client as any).metadataVersion).toBe(7);
        expect(client.getMetadata()?.currentModelCode).toBe('acknowledged');
    });
});
