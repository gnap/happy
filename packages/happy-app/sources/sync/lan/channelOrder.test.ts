import { describe, expect, it } from 'vitest';
import { DEFAULT_CHANNEL_PRIORITY, normalizeChannelPriority, pickChannel } from './channelOrder';

const all = { lan: true, relay: true, server: true };

describe('normalizeChannelPriority', () => {
    it('keeps a valid subset in order', () => {
        expect(normalizeChannelPriority(['relay', 'lan'])).toEqual(['relay', 'lan']);
    });
    it('drops unknown and repeated entries', () => {
        expect(normalizeChannelPriority(['relay', 'x', 'relay', 'server'])).toEqual(['relay', 'server']);
    });

    /**
     * The stored list is the set of *enabled* channels, so an omitted one is a channel the user
     * turned off — which means a list stored before the relay existed reads as "relay off" on every
     * device that has not been asked since. It is the old default, not a decision, and it migrates.
     */
    it('migrates the list stored before the relay was a channel', () => {
        expect(normalizeChannelPriority(['lan', 'server'])).toEqual(DEFAULT_CHANNEL_PRIORITY);
        // A list that is *not* that old default is still taken at its word.
        expect(normalizeChannelPriority(['lan', 'server', 'relay'])).toEqual(['lan', 'server', 'relay']);
        expect(normalizeChannelPriority(['server', 'lan'])).toEqual(['server', 'lan']);
    });
    it('falls back to the default when nothing usable is left', () => {
        expect(normalizeChannelPriority([])).toEqual(DEFAULT_CHANNEL_PRIORITY);
        expect(normalizeChannelPriority('lan')).toEqual(DEFAULT_CHANNEL_PRIORITY);
    });
});

describe('pickChannel', () => {
    it('takes the first reachable channel in order', () => {
        expect(pickChannel(['relay', 'lan', 'server'], all).channel).toBe('relay');
        expect(pickChannel(['lan', 'server', 'relay'], { ...all, lan: false }).channel).toBe('server');
    });
    it('default order prefers the relay to the server', () => {
        // The relay reaches the daemon that owns the session; the server is the last resort.
        expect(DEFAULT_CHANNEL_PRIORITY).toEqual(['lan', 'relay', 'server']);
        expect(pickChannel(DEFAULT_CHANNEL_PRIORITY, { lan: false, relay: true, server: true }).channel).toBe('relay');
        expect(pickChannel(DEFAULT_CHANNEL_PRIORITY, { lan: false, relay: false, server: true }).channel).toBe('server');
    });
    it('never leaves the enabled set, even when nothing is reachable', () => {
        const none = { lan: false, relay: false, server: false };
        expect(pickChannel(['lan'], { ...none, relay: true, server: true })).toEqual({ channel: 'lan', reachable: false });
        expect(pickChannel(['relay', 'server'], none).channel).toBe('relay');
    });
});
