/**
 * One encrypted attachment, downloaded and decrypted on demand.
 *
 * Pictures load themselves (see `useAttachmentImage`); documents and other
 * files wait for a tap, because automatic downloads of arbitrary sizes are not
 * what a chat card should start. The state machine is the same one the card
 * shows: idle ring, spinner while fetching, a check when it is here, and a
 * failed ring that retries on the next tap.
 */
import * as React from 'react';
import { loadAttachmentBytes } from './useAttachmentImage';

export type AttachmentDownloadStatus = 'idle' | 'downloading' | 'downloaded' | 'failed';

export interface AttachmentDownloadState {
    status: AttachmentDownloadStatus;
    bytes: Uint8Array | null;
    /** Fetch (or reuse the bytes already fetched). Returns null when the download failed. */
    load: () => Promise<Uint8Array | null>;
}

export function useAttachmentDownload(
    sessionId: string | undefined,
    ref: string | undefined,
): AttachmentDownloadState {
    const [status, setStatus] = React.useState<AttachmentDownloadStatus>('idle');
    const [bytes, setBytes] = React.useState<Uint8Array | null>(null);
    const inFlight = React.useRef<Promise<Uint8Array | null> | null>(null);
    const bytesRef = React.useRef<Uint8Array | null>(null);
    const targetRef = React.useRef(`${sessionId ?? ''}\u0000${ref ?? ''}`);

    React.useEffect(() => {
        const target = `${sessionId ?? ''}\u0000${ref ?? ''}`;
        if (targetRef.current !== target) {
            targetRef.current = target;
            inFlight.current = null;
            bytesRef.current = null;
            setBytes(null);
            setStatus('idle');
        }
    }, [sessionId, ref]);

    const load = React.useCallback(async (): Promise<Uint8Array | null> => {
        if (!sessionId || !ref) {
            setStatus('failed');
            return null;
        }
        if (bytesRef.current) {
            return bytesRef.current;
        }
        if (inFlight.current) {
            return inFlight.current;
        }
        const target = `${sessionId}\u0000${ref}`;
        setStatus('downloading');
        let promise: Promise<Uint8Array | null>;
        promise = loadAttachmentBytes(sessionId, ref).then((loaded) => {
            if (targetRef.current !== target) {
                return null;
            }
            if (loaded) {
                bytesRef.current = loaded;
                setBytes(loaded);
                setStatus('downloaded');
            } else {
                setStatus('failed');
            }
            return loaded;
        }).finally(() => {
            if (inFlight.current === promise) {
                inFlight.current = null;
            }
        });
        inFlight.current = promise;
        return promise;
    }, [sessionId, ref]);

    return { status, bytes, load };
}
