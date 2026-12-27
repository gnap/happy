import { ReadableStream as ReadableStreamPolyfill } from 'web-streams-polyfill';

/**
 * Expo's streaming `fetch` builds its response body with a global `ReadableStream`. Expo Metro
 * injects one on the standard native/web targets, but the macOS React Native bundle can start
 * without it, which left every SSE stream retrying with "Property 'ReadableStream' doesn't exist".
 * Keep the platform-provided implementation when it exists and fill only the missing global.
 */
if (typeof globalThis.ReadableStream === 'undefined') {
    (globalThis as unknown as { ReadableStream: typeof ReadableStreamPolyfill }).ReadableStream = ReadableStreamPolyfill;
}
