const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Mirrors react-native-quick-base64: the second argument selects URL-safe
// output (`-`/`_`, no padding), which LAN proofs and secret keys rely on.
export function fromByteArray(bytes: Uint8Array | number[], urlSafe = false): string {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let out = '';
    for (let i = 0; i < data.length; i += 3) {
        const a = data[i];
        const b = i + 1 < data.length ? data[i + 1] : 0;
        const c = i + 2 < data.length ? data[i + 2] : 0;
        out += ALPHABET[a >> 2];
        out += ALPHABET[((a & 3) << 4) | (b >> 4)];
        out += i + 1 < data.length ? ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
        out += i + 2 < data.length ? ALPHABET[c & 63] : '=';
    }
    if (urlSafe) {
        return out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    return out;
}

export function toByteArray(base64: string, removeLinebreaks = false): Uint8Array {
    let normalized = base64.replace(/-/g, '+').replace(/_/g, '/');
    if (removeLinebreaks) {
        normalized = normalized.replace(/[\r\n]/g, '');
    }
    // Ignore padding and whitespace; decode only the alphabet characters.
    const clean = normalized.replace(/[^A-Za-z0-9+/]/g, '');
    const len = clean.length;
    const out = new Uint8Array(Math.floor((len * 3) / 4));
    let p = 0;
    for (let i = 0; i < len; i += 4) {
        const c0 = ALPHABET.indexOf(clean[i]);
        const c1 = i + 1 < len ? ALPHABET.indexOf(clean[i + 1]) : 0;
        const c2 = i + 2 < len ? ALPHABET.indexOf(clean[i + 2]) : 0;
        const c3 = i + 3 < len ? ALPHABET.indexOf(clean[i + 3]) : 0;
        const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (p < out.length) out[p++] = (n >> 16) & 255;
        if (p < out.length) out[p++] = (n >> 8) & 255;
        if (p < out.length) out[p++] = n & 255;
    }
    return out;
}

export const native = {};
export default { fromByteArray, toByteArray };
