import {
    getHappyIosNetworkNativeModule,
    type HappyIosNetworkNativeModule,
} from './iosNativeModule';

const READY_STATE_CONNECTING = 0;
const READY_STATE_OPEN = 1;
const READY_STATE_CLOSING = 2;
const READY_STATE_CLOSED = 3;

type WebSocketEventType = 'open' | 'close' | 'error' | 'message';

type NativeWebSocketEvent = {
    id: string;
    type: WebSocketEventType;
    text?: string;
    binary?: string;
    code?: number;
    reason?: string;
    wasClean?: boolean;
    message?: string;
    protocol?: string;
};

let nextId = 1;
let nativeListenerInstalled = false;
const sockets = new Map<string, IosBackedWebSocket>();

function ensureNativeListener(native: HappyIosNetworkNativeModule): void {
    if (nativeListenerInstalled) return;
    nativeListenerInstalled = true;
    native.addListener('onWebSocketEvent', (raw: unknown) => {
        const event = raw as NativeWebSocketEvent;
        if (!event || typeof event.id !== 'string') return;
        sockets.get(event.id)?._handleNativeEvent(event);
    });
}

function encodeBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function decodeBase64(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function webSocketPathname(url: string): string | null {
    try {
        if (typeof URL === 'function') {
            return new URL(url).pathname;
        }
    } catch {
        // Fall through to the small parser below.
    }
    const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/.exec(url);
    return match ? (match[1] ?? '/') : null;
}

/**
 * Metro's dev server owns WebSockets on /hot (Fast Refresh) and /message
 * (dev commands). Those must stay on React Native's own WebSocket: wrapping
 * them in URLSession breaks Fast Refresh, and Expo's bundle-splitting code
 * reloads the app in a loop whenever the HMR socket is unavailable.
 */
export function isDevServerWebSocketUrl(url: string): boolean {
    const pathname = webSocketPathname(url);
    if (!pathname) {
        return false;
    }
    const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    return normalized === '/hot' || normalized === '/message';
}

/**
 * Browser-WebSocket-compatible wrapper over the local HappyIosNetwork module
 * (URLSessionWebSocketTask). Installed globally only when the setting was
 * enabled at launch, before socket.io-client / LAN / relay code captures the
 * WebSocket constructor.
 */
export class IosBackedWebSocket {
    static readonly CONNECTING = READY_STATE_CONNECTING;
    static readonly OPEN = READY_STATE_OPEN;
    static readonly CLOSING = READY_STATE_CLOSING;
    static readonly CLOSED = READY_STATE_CLOSED;

    readonly CONNECTING = READY_STATE_CONNECTING;
    readonly OPEN = READY_STATE_OPEN;
    readonly CLOSING = READY_STATE_CLOSING;
    readonly CLOSED = READY_STATE_CLOSED;

    binaryType: 'arraybuffer' | 'blob' = 'blob';
    readyState: number = READY_STATE_CONNECTING;
    url: string;
    protocol: string = '';
    extensions: string = '';
    bufferedAmount: number = 0;

    onopen: ((ev: any) => void) | null = null;
    onclose: ((ev: any) => void) | null = null;
    onerror: ((ev: any) => void) | null = null;
    onmessage: ((ev: any) => void) | null = null;

    private readonly id: string;
    private readonly native: HappyIosNetworkNativeModule | null;
    private readonly protocols: string[];
    private readonly headers: Record<string, string>;
    private readonly handlers: Record<WebSocketEventType, Set<(ev: any) => void>> = {
        open: new Set(),
        close: new Set(),
        error: new Set(),
        message: new Set(),
    };
    private closeRequested = false;
    private closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        url: string,
        protocols?: string | string[],
        options?: { headers?: Record<string, string> },
    ) {
        this.id = `happy-ios-ws-${nextId++}`;
        this.url = url;
        this.protocols = typeof protocols === 'string'
            ? [protocols]
            : Array.isArray(protocols)
                ? protocols
                : [];
        this.protocol = this.protocols[0] ?? '';
        this.headers = options?.headers ?? {};
        this.native = getHappyIosNetworkNativeModule();

        if (!this.native) {
            this.#fail(new Error('HappyIosNetwork native module is unavailable'));
            return;
        }

        ensureNativeListener(this.native);
        sockets.set(this.id, this);
        void this.native
            .connectWebSocket(this.id, this.url, this.headers, this.protocols)
            .then((started) => {
                if (!started) {
                    this.#fail(new Error('Native WebSocket could not start'));
                }
            })
            .catch((error) => {
                this.#fail(error instanceof Error ? error : new Error(String(error)));
            });
    }

    _handleNativeEvent(event: NativeWebSocketEvent): void {
        if (event.type === 'open') {
            if (this.closeRequested || this.readyState !== READY_STATE_CONNECTING) {
                return;
            }
            this.readyState = READY_STATE_OPEN;
            if (event.protocol) this.protocol = event.protocol;
            this.#emit('open', { type: 'open', target: this });
            return;
        }

        if (event.type === 'message') {
            if (this.readyState !== READY_STATE_OPEN || this.closeRequested) {
                return;
            }
            let data: string | ArrayBuffer | Blob;
            if (typeof event.text === 'string') {
                data = event.text;
            } else {
                const bytes = decodeBase64(event.binary ?? '');
                if (this.binaryType === 'arraybuffer' || typeof Blob === 'undefined') {
                    data = bytes.buffer as ArrayBuffer;
                } else {
                    data = new Blob([bytes.buffer as ArrayBuffer]);
                }
            }
            this.#emit('message', { type: 'message', data, target: this });
            return;
        }

        if (event.type === 'error') {
            this.#emit('error', {
                type: 'error',
                error: event.message ?? 'WebSocket error',
                target: this,
            });
            return;
        }

        if (event.type === 'close') {
            const code = event.code ?? 1006;
            const reason = event.reason ?? '';
            this.#finishClose(code, reason, event.wasClean ?? code === 1000);
        }
    }

    send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
        if (this.readyState !== READY_STATE_OPEN || !this.native) {
            throw new Error('WebSocket is not open');
        }
        if (typeof data === 'string') {
            if (!this.native.sendWebSocketText(this.id, data)) {
                // The native task is already gone (a suspension can drop it before JS hears the
                // close). Finish locally so callers are not left writing into a socket that looks
                // open forever.
                this.#emit('error', { type: 'error', target: this });
                this.#finishClose(1006, 'native WebSocket is no longer open', false);
            }
            return;
        }
        if (data instanceof ArrayBuffer) {
            this.#sendBinary(new Uint8Array(data));
            return;
        }
        if (ArrayBuffer.isView(data)) {
            const view = data as ArrayBufferView;
            this.#sendBinary(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
            return;
        }
        if (typeof Blob !== 'undefined' && data instanceof Blob) {
            void data.arrayBuffer()
                .then((buffer) => this.#sendBinary(new Uint8Array(buffer)))
                .catch((error) => this.#emit('error', { type: 'error', error, target: this }));
            return;
        }
        throw new Error('Unsupported WebSocket.send() data type');
    }

    #sendBinary(bytes: Uint8Array): void {
        if (!this.native || this.readyState !== READY_STATE_OPEN) return;
        if (!this.native.sendWebSocketBinary(this.id, encodeBase64(bytes))) {
            this.#emit('error', { type: 'error', target: this });
            this.#finishClose(1006, 'native WebSocket is no longer open', false);
        }
    }

    close(code: number = 1000, reason: string = ''): void {
        if (this.closeRequested || this.readyState === READY_STATE_CLOSED) return;
        this.closeRequested = true;
        this.readyState = READY_STATE_CLOSING;
        let closedByNative = false;
        try {
            closedByNative = this.native?.closeWebSocket(this.id, code, reason) ?? false;
        } catch {
            closedByNative = false;
        }
        if (!closedByNative) {
            // The native entry may already be gone (an OS suspension can drop the task and let its
            // close event go unseen). Finish locally so callers like RelayHub are not left with a
            // socket stuck in CLOSING forever.
            this.#finishClose(code, reason, false);
        } else if (this.readyState !== READY_STATE_CLOSED) {
            // The entry existed when we closed it, but the native close event can still be lost
            // across a suspension. Do not let that leave the wrapper in CLOSING for the life of
            // the process.
            this.closeFallbackTimer = setTimeout(() => {
                this.closeFallbackTimer = null;
                this.#finishClose(code, reason, false);
            }, 1_000);
            (this.closeFallbackTimer as unknown as { unref?: () => void }).unref?.();
        }
    }

    addEventListener(type: string, listener: (ev: any) => void): void {
        const key = type as WebSocketEventType;
        if (key in this.handlers) {
            this.handlers[key].add(listener);
        }
    }

    removeEventListener(type: string, listener: (ev: any) => void): void {
        const key = type as WebSocketEventType;
        if (key in this.handlers) {
            this.handlers[key].delete(listener);
        }
    }

    dispatchEvent(ev: any): boolean {
        if (ev && typeof ev.type === 'string') {
            this.#emit(ev.type as WebSocketEventType, ev);
        }
        return true;
    }

    #emit(type: WebSocketEventType, event: any): void {
        const property = type === 'open'
            ? this.onopen
            : type === 'close'
                ? this.onclose
                : type === 'error'
                    ? this.onerror
                    : this.onmessage;
        if (property) {
            try {
                property(event);
            } catch {
                // Browser WebSocket swallows handler errors silently.
            }
        }
        for (const listener of this.handlers[type]) {
            try {
                listener(event);
            } catch {
                // Same as above.
            }
        }
    }

    #fail(error: Error): void {
        if (this.readyState === READY_STATE_CLOSED) return;
        this.#emit('error', { type: 'error', error, target: this });
        this.#finishClose(1006, error.message, false);
    }

    #finishClose(code: number, reason: string, wasClean: boolean): void {
        if (this.readyState === READY_STATE_CLOSED) return;
        if (this.closeFallbackTimer) {
            clearTimeout(this.closeFallbackTimer);
            this.closeFallbackTimer = null;
        }
        this.readyState = READY_STATE_CLOSED;
        sockets.delete(this.id);
        this.#emit('close', {
            type: 'close',
            target: this,
            code,
            reason,
            wasClean,
        });
    }
}

type NativeWebSocketConstructor = new (
    url: string,
    protocols?: string | string[],
) => WebSocket;

let installedWebSocketConstructor: unknown = null;

/**
 * Install the native-backed WebSocket constructor for the current app launch.
 * The dev server's HMR/message sockets are deliberately delegated to the
 * original React Native constructor so development tooling is unaffected.
 */
export function installIosWebSocketGlobal(): boolean {
    const native = getHappyIosNetworkNativeModule();
    if (!native || typeof globalThis === 'undefined') {
        return false;
    }
    ensureNativeListener(native);

    const g = globalThis as any;
    if (installedWebSocketConstructor !== null && g.WebSocket === installedWebSocketConstructor) {
        return true;
    }

    const OriginalWebSocket = typeof g.WebSocket === 'function'
        ? (g.WebSocket as NativeWebSocketConstructor)
        : null;

    class HappyIosWebSocket extends IosBackedWebSocket {
        constructor(
            url: string,
            protocols?: string | string[],
            options?: { headers?: Record<string, string> },
        ) {
            if (OriginalWebSocket && isDevServerWebSocketUrl(url)) {
                return new OriginalWebSocket(url, protocols) as unknown as HappyIosWebSocket;
            }
            super(url, protocols, options);
        }
    }

    installedWebSocketConstructor = HappyIosWebSocket;
    g.WebSocket = HappyIosWebSocket;
    g.MozWebSocket = HappyIosWebSocket;
    return true;
}
