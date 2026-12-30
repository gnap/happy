/**
 * The three channels this App has, each answering the questions in `./types` out of its own state —
 * and nothing above this file knowing what that state looks like.
 *
 * This is where channel-shaped knowledge is allowed to live: which socket is open, which sightings
 * exist, whose directory says what. Each driver is a thin reader of the store slice it is handed;
 * the merge happens in `./resolve`, so a row, a count and a status line all get the same answer by
 * asking the same question.
 */

import { normalizeChannelPriority } from '@/sync/lan/channelOrder';
import { getExpectedSessionStatus, getExpectedStatusSince } from '@/sync/sessionExpectedStatus';
import { DEFAULT_RELAY_URL, relayOriginOf } from '@/sync/lan/relayHub';
import { candidateInputsFor, orderedCandidates, type Candidate } from './candidates';
import { candidateKey, type CandidateHealth } from './health';
import type { DaemonConnectionState } from '@/sync/lan/daemonConnections';
import type { DaemonRoute } from '@/sync/lan/types';
import type { SessionChannel } from '@/sync/lan/types';
import type { ChannelDriver, ChannelLinkState, ChannelOperation , ChannelEndpoint } from './types';
import { ownerReportsPresent } from '@/utils/sessionRestart';

/**
 * The slice of the store the drivers read.
 *
 * Declared as its own type rather than taken as the store's, so a driver can be built in a test out
 * of a handful of fields — which is the whole reason these are separable from the store at all.
 */
export type ChannelState = {
    socketStatus: string;
    sessions: Record<string, {
        active: boolean;
        activeAt: number;
        metadata?: { expectedStatus?: string; expectedStatusSince?: number } | null;
    }>;
    machines: Record<string, { active?: boolean } | undefined>;
    daemonSockets: Record<string, DaemonConnectionState>;
    daemonSessionList: Record<string, { isAlive: boolean; via: string; at: number; origin?: 'daemon' | 'server'; restartingSince?: number }>;
    lanSightings: Record<string, { baseUrl?: string; machineId?: string } | undefined>;
    /** Whether this device is on a network where LAN daemons can be reached (Wi-Fi or Ethernet). */
    lanNetworkAvailable: boolean;
    /** Where machines published themselves on this network, for when discovery cannot find them. */
    lanEndpoints: Record<string, { baseUrls?: string[]; at?: number } | undefined>;
    /**
     * What is known about each address: whether anything has answered there, and how recently it
     * stopped. This is what makes "the machine is on the LAN" a claim with evidence behind it,
     * instead of a claim a published blob makes by existing.
     */
    candidateHealth: Record<string, CandidateHealth>;
    relayEndpoints: Record<string, { baseUrl?: string; source?: string } | undefined>;
    relayDirectory: Record<string, { at: number; sessions: { happySessionId?: string; sessionUid?: string; tag?: string; isAlive: boolean; origin?: 'daemon' | 'server'; restartingSince?: number }[] }>;
    relayHubConnected: boolean;
};

/**
 * What a machine's own API can do.
 *
 * The daemon serves reads, takes a message for a session it already has, restarts that session's
 * process, starts sessions as a logged transaction, and says what it is running. Operations that
 * need something only the machine can do (federation) live here too; `/lan/` routes it refuses
 * remain absent from this set.
 */
const DAEMON_OPERATIONS: ReadonlySet<ChannelOperation> = new Set([
    'read',
    'send',
    'restart',
    'identity',
    'listSessions',
    'archive',
    'delete',
    // Starting a session is the machine's own work: it owns the directory, the process and the
    // lifecycle log, and the server only names the session afterwards. Listing it here is what
    // lets a new session be created while the server channel is down.
    'spawn',
    // Request/response session RPCs are forwarded to the live session over the daemon socket.
    'rpc',
    // Machine-scoped RPCs (bash, stop-daemon, …) run on the daemon's own handler table; with the
    // machine key from the server or `/lan/machine`, the App can ask them over the LAN too.
    'machineRpc',
    // Machine metadata updates are forwarded by the daemon to the server when it is up and
    // queued locally for replay when it is not, so the App's own channel can carry them too.
    'machineMetadata',
    // Links are installed by the machine and verified by its account proof; the server has no
    // concept of them.
    'federation',
]);

/**
 * What the server can be asked for.
 *
 * Everything except the questions that are *about a machine*: what build it is running, and what its
 * own log says it has started. Those have no server-side answer — the daemon is the only party that
 * knows — and a server that claims otherwise would be asked and would have to refuse, which is the
 * "discover it by failing" this layer exists to replace.
 */
const SERVER_OPERATIONS: ReadonlySet<ChannelOperation> = new Set([
    'read',
    'send',
    'restart',
    'spawn',
    'stop',
    'exec',
    'rpc',
    'machineRpc',
    'machineMetadata',
]);

/** A connection this App is holding to a machine, on any route. */
/**
 * The endpoints a channel would use for a machine, best first.
 *
 * One wrapper around the ordering so the three drivers cannot drift: `routes` is the only thing a
 * channel decides here, and everything else — health, source ranking, demotions — is the same for
 * all of them because it is about addresses, not about channels.
 */
function candidatesFor(
    state: ChannelState,
    machineId: string,
    now: number,
    routes: DaemonRoute[],
    options?: { forRead?: boolean },
): Candidate[] {
    // A read skips an address that has been failing: a page can cost a full timeout, so the read
    // cannot walk the list the way opening a socket can.
    return orderedCandidates(machineId, candidateInputsFor(state, machineId, { now, routes, forRead: options?.forRead }));
}

/** The same list, in the shape anything outside the channel layer sends to. */
function asEndpoints(candidates: readonly Candidate[]): ChannelEndpoint[] {
    return candidates.map((candidate) => ({
        kind: 'address' as const,
        route: candidate.route,
        baseUrl: candidate.baseUrl,
        source: candidate.source,
    }));
}

/**
 * Whether anything has *answered* at this address, from this device.
 *
 * Two ways, and both are observations rather than claims: a connection this App is holding there
 * came up and passed its heartbeat, or something this App asked came back. A published address is
 * neither — it is the machine saying where it is, which on a machine that is on its own network is
 * an address this device cannot use at all.
 */
const answeredAt = (state: ChannelState, candidate: Candidate): boolean =>
    // A socket that is up *now*, at that address. This is the only evidence that stays true as the
    // network changes: a socket is continuously verified by its heartbeat, so it cannot go quietly
    // stale, while "something answered there once" has no expiry at all — an address that answered
    // an hour ago, on a network this device has since left, would keep a machine looking reachable
    // here forever, which is exactly what it looked like.
    state.daemonSockets[`${candidate.machineId}:${candidate.route}`]?.phase === 'live'
    && state.daemonSockets[`${candidate.machineId}:${candidate.route}`]?.baseUrl === candidate.baseUrl;

const heldSocket = (state: ChannelState, machineId: string, route: SessionChannel): boolean =>
    Object.entries(state.daemonSockets).some(
        ([key, socket]) => key.startsWith(`${machineId}:`) && socket.route === route && socket.phase === 'live'
    );

/**
 * The server's copy of the session.
 *
 * It answers for every session it has ever been told about, which is both its value and its
 * limitation: it is the only channel that still knows a session exists when nothing can reach the
 * machine, and the only one whose answer can be minutes out of date. It says `active` — the
 * session's own last report to it — and never guesses on the machine's behalf.
 *
 * Its link is the App's one connection to the server, so it is drawn whenever it is switched on:
 * "connected", "trying", or plainly not there. It is never absent, because unlike the LAN there is
 * nothing conditional about it existing.
 */
/** Whether the server's own connection is usable at all — the same measurement `machine()` makes. */
const serverCanCarry = (socketStatus: ChannelState['socketStatus']): boolean =>
    socketStatus !== 'disconnected' && socketStatus !== 'error';

function serverDriver(state: ChannelState): ChannelDriver {
    return {
        channel: 'server',
        link: () => (state.socketStatus === 'connected' ? 'connected'
            : state.socketStatus === 'connecting' ? 'connecting'
                : 'off'),
        machine: (machineId) => {
            // Reachable asks only whether the App's connection to the server is usable — the server
            // holds every session it has been told about, so a machine it has never heard of is
            // still routable through it. "Connecting" and an auth failure are not "down": the first
            // is on its way, and the second is a credential the App is still holding.
            const reachable = state.socketStatus !== 'disconnected' && state.socketStatus !== 'error';
            // Alive is the server's own record of the machine, and it says nothing about
            // reachability: the server can serve a machine's sessions long after the machine went.
            const machine = state.machines[machineId] as { active?: boolean } | undefined;
            return { reachable, alive: reachable && machine?.active === true };
        },
        // The server is always a channel this machine has while it is switched on: a server that
        // does not report the machine is still a channel the App could use.
        capable: () => true,
        // The server is a peer channel: its capabilities are declared here and compared with the
        // machine drivers' through the same `accepts`/priority path, never assumed outside them.
        supports: (operation) => SERVER_OPERATIONS.has(operation),
        // The server is one connection rather than a set of addresses, so it is named rather than
        // addressed — and it offers itself only while that connection is usable.
        endpoints: () => (serverCanCarry(state.socketStatus) ? [{ kind: 'server' as const }] : []),
        // No socket to hold: this *is* the socket.
        socketTarget: () => null,
        // `supports` above says what this channel can carry; what is left is whether its
        // connection is usable at all.
        accepts: () => serverCanCarry(state.socketStatus),
        session: (sessionId) => {
            const session = state.sessions[sessionId];
            if (!session) {
                return null;
            }
            // An owner-stated expectation outranks the server's presence record. The server's
            // `active` is a heartbeat timeout, so an idle session falls away after ten minutes
            // while its owner still expects it to be online. An explicit `offline` is the owner
            // saying it is not, and its negative settles the reach just like the daemon's own.
            const expected = getExpectedSessionStatus(session.metadata);
            if (expected !== undefined) {
                return {
                    reaching: expected === 'online',
                    ...(expected === 'offline' ? { fromOwner: true } : {}),
                    seenAt: getExpectedStatusSince(session.metadata) ?? session.activeAt,
                };
            }
            return { reaching: session.active, seenAt: session.activeAt };
        },
    };
}

/**
 * The machine on this network.
 *
 * Two ways it reaches a session, and the difference matters when reading the counts: the daemon may
 * have answered with the session itself and said it is alive, or this App may be holding a session
 * open over the LAN — which is enough, because the LAN's reader is the machine, so a session being
 * read there is one the machine is serving whatever the server last heard from it.
 */
/**
 * How this App's socket to one machine over one route is doing, or null when it holds none.
 *
 * The per-machine counterpart of `link()`. The header asks whether the transport is up at all; a
 * machine row asks about that machine. Reads over the LAN keep working with the socket down, so a
 * machine can be reachable and its link reconnecting at once — this is the second half of that
 * answer, and the reason the two used to disagree in opposite directions: the header showed a dead
 * link, the row showed a green reachable machine.
 */
function machineLinkFor(state: ChannelState, machineId: string, route: DaemonRoute): ChannelLinkState | null {
    const socket = state.daemonSockets[`${machineId}:${route}`];
    if (!socket) {
        return null;
    }
    if (socket.phase === 'live') {
        return 'connected';
    }
    if (socket.phase === 'opening' || socket.phase === 'retrying') {
        return 'connecting';
    }
    return 'off';
}

function lanDriver(state: ChannelState): ChannelDriver {
    if (!state.lanNetworkAvailable) {
        // The device is on cellular/VPN, not a local network: no LAN address can work here and
        // retrying one only leaves the channel stuck on "connecting".
        return {
            channel: 'lan',
            link: () => null,
            machineLink: () => null,
            session: () => null,
            machine: () => null,
            capable: () => false,
            supports: (operation) => DAEMON_OPERATIONS.has(operation),
            endpoints: () => [],
            socketTarget: () => null,
            accepts: () => false,
        };
    }
    const anySocket = (): boolean =>
        Object.values(state.daemonSockets).some((socket) => socket.route === 'lan' && socket.phase === 'live');
    const anySocketInProgress = (): boolean =>
        Object.values(state.daemonSockets).some((socket) => socket.route === 'lan' && (socket.phase === 'opening' || socket.phase === 'retrying'));
    return {
        channel: 'lan',
        // A socket being rebuilt after a network move is still this device trying to keep the LAN
        // channel: without this, clearing the old sightings made the icon disappear for the moment
        // the fresh sockets were opening.
        link: () => (anySocket() ? 'connected'
            : Object.keys(state.lanSightings).length > 0 || anySocketInProgress() ? 'connecting'
                : null),
        machineLink: (machineId) => machineLinkFor(state, machineId, 'lan'),
        machine: (machineId, now) => {
            // Every address this machine could be reached at, minus the ones that have been tried and
            // demoted. A machine with an address nothing has tried yet is reachable — that is what
            // makes it worth trying — and it is not *alive*, which is the badge's question and
            // requires something to have answered.
            //
            // What this replaced: `machineId in lanEndpoints` as both answers. A published address
            // said the machine was up whether or not it could be reached there, so the channel was
            // selected, failed, and was selected again the moment the failure was forgotten.
            const candidates = orderedCandidates(machineId, candidateInputsFor(state, machineId, { now, routes: ['lan'] }));
            if (candidates.length === 0) {
                return null;
            }
            // Reachable **from here**, which is a different question from "the machine says it has an
            // address". A machine on its own network publishes its own address, and to this device
            // that is a claim it cannot use — so an address nothing has answered at is a thing worth
            // *trying*, not reachability. What turns one into the other is an answer: a socket this
            // App holds coming up, or a read that came back. Discovery and the address probes exist
            // for exactly this distinction, and reporting a claim as reachability made them pointless.
            // A sighting is an observation too, and the strongest kind: mDNS reaches this device's
            // own segment only, so a machine advertising here is on this network.
            const answered = machineId in state.lanSightings || candidates.some((candidate) => answeredAt(state, candidate));
            return { reachable: answered, alive: answered };
        },
        // Seen once on this network is what earns the glyph, whether or not it is up now.
        // Seen by a browse, or published by the machine itself — the second is what makes the LAN
        // usable on a network where multicast never reaches anyone.
        // Capability is an observation too, and for the same reason: the glyph means "this device
        // has this channel for that machine", and a machine that merely published an address has
        // not been observed at all — on a machine on its own network, that address is one this
        // device cannot use. Drawing the glyph for it is exactly the wifi icon on a machine that is
        // not on this network.
        capable: (machineId) => machineId in state.lanSightings
            || candidatesFor(state, machineId, Date.now(), ['lan']).some((candidate) => answeredAt(state, candidate)),
        // Whether it is reaching it *now* is `machine().alive` above: the glyph is drawn grey for
        // capable-but-quiet, which is what the two together mean.
        endpoints: (machineId, now, options) => asEndpoints(candidatesFor(state, machineId, now, ['lan'], options)),
        // A socket is what turns a claimed address into a proven one, so this is the best address
        // even when nothing has answered there yet — that is the point of opening it. Once a
        // published address has been demoted, stop opening sockets at it until fresh evidence
        // (an mDNS sighting, a new endpoint, a network change) re-arms it: retrying a stale
        // published LAN address forever is noise, not discovery.
        socketTarget: (machineId, now) => {
            const target = candidatesFor(state, machineId, now, ['lan']).find((candidate) =>
                candidate.source !== 'published'
                || state.candidateHealth[candidateKey(machineId, 'lan', candidate.baseUrl)]?.phase !== 'down');
            return target ? asEndpoints([target])[0] ?? null : null;
        },
        accepts: (operation, machineId, now) =>
            DAEMON_OPERATIONS.has(operation) && candidatesFor(state, machineId, now, ['lan']).length > 0,
        // A machine can serve its own sessions: read them, take a message, restart a process, start
        // a session as its own logged transaction, say what it is running. Operations absent from
        // the set are not offered to this channel rather than discovered by failing.
        supports: (operation) => DAEMON_OPERATIONS.has(operation),
        session: (sessionId, machineId, now) => {
            const answered = state.daemonSessionList[sessionId];
            // An imported server-only row is in this machine's catalog because the daemon knows
            // the account's sessions, not because this machine runs it. Its `isAlive: false` says
            // "not here", which is not the owner's answer about whether the session exists.
            if (answered?.via === 'lan' && answered.origin !== 'server') {
                // The machine's own summary of its sessions, so its "not alive" is the fact rather
                // than this channel's view of it. The socket below is an inference and is not.
                // A restart is the one "not alive" that is not the session being gone: the row
                // says so itself, and `restartingSince` is that statement.
                return { reaching: ownerReportsPresent(answered, now), fromOwner: true, seenAt: answered.at };
            }
            if (machineId && heldSocket(state, machineId, 'lan')) {
                return { reaching: true };
            }
            return null;
        },
    };
}

/**
 * Where the relay is.
 *
 * Learned, not configured: a daemon knows the relay it dials out to and publishes the route it
 * built from it, so the App reads the address off the machines it already has. The built-in
 * default only covers a device that has not synced with the server yet — the one case where
 * nothing has been published and there is still a relay to be reached.
 */
export function relayOriginFrom(endpoints: ChannelState['relayEndpoints']): string {
    for (const endpoint of Object.values(endpoints)) {
        const origin = endpoint?.baseUrl ? relayOriginOf(endpoint.baseUrl) : null;
        if (origin) {
            return origin;
        }
    }
    return DEFAULT_RELAY_URL;
}

/**
 * The same machine through the hub, for when it is not on this network.
 *
 * The relay publishes each daemon's own session summary, so this knows what is on a machine without
 * asking it and without holding a connection to it — and says nothing at all about a machine the
 * relay is not carrying, which is what keeps its silence from reading as an answer.
 *
 * Reaching a machine over the relay needs the relay to be *carrying* it, not merely to have an
 * address for it: every machine key on this device derives a relay address, whether or not that
 * machine's daemon ever dialled the hub (`source: 'derived'`). A derived address is how the App
 * would try, not evidence that anything is there.
 */
function relayDriver(state: ChannelState): ChannelDriver {
    const carrying = (machineId: string): boolean =>
        machineId in state.relayDirectory || state.relayEndpoints[machineId]?.source === 'published';
    return {
        channel: 'relay',
        // The relay is its one connection to the hub, not the per-machine streams it carries: while
        // it is switched on and not yet reached, the App is trying, which is the blue.
        link: () => (state.relayHubConnected ? 'connected' : 'connecting'),
        // The relay's whole transport, and the only reason its enablement is not just a filter:
        // this connection has to exist before any machine behind it can. The driver is in the list
        // only while the channel is switched on, so answering here is both "where" and "whether".
        hubTarget: () => relayOriginFrom(state.relayEndpoints),
        // No `machineLink`: the relay's link is the hub, which is one connection for every machine.
        // A per-machine stream can be opening or retrying inside it — that is a transport detail,
        // and surfacing it here made one machine's reconnecting stream paint the relay as
        // "connecting" while the hub was up and the channel served every other machine. The stream
        // is still logged (`could not open the relay connection to …`) for diagnosis.
        // Same operations as the LAN: it is the same daemon and the same API, reached the other way.
        supports: (operation) => DAEMON_OPERATIONS.has(operation),
        // The relay vouches for what it is holding, and the machine vouches for a route it
        // published itself. A route derived from the machine key is not evidence its daemon runs a
        // relay client — every machine has one — which is why hosts that never published grew a
        // relay glyph they had not earned.
        capable: (machineId) => carrying(machineId),
        // Offered whether or not the hub is up: these are HTTPS requests to the relay, and the hub
        // is a different transport (the stream a machine's live socket rides). Treating a hub
        // reconnect as "this machine cannot be reached over the relay" sent sessions to the server
        // on a failure of ours, not of the route — and the route's own failures are what the address
        // health records.
        endpoints: (machineId, now, options) => asEndpoints(candidatesFor(state, machineId, now, ['relay'], options)),
        // A socket to the relay only when the relay is *carrying* the machine: every machine with a
        // key has a derived relay address, and holding a stream open for each of those would be a
        // connection to a machine that never dialled in.
        socketTarget: (machineId, now) => (!state.relayHubConnected || !carrying(machineId)
            ? null
            : asEndpoints(candidatesFor(state, machineId, now, ['relay']))[0] ?? null),
        accepts: (operation, machineId, now) =>
            DAEMON_OPERATIONS.has(operation) && candidatesFor(state, machineId, now, ['relay']).length > 0,
        machine: (machineId, now) => {
            // Same asymmetry as the LAN, with one extra rule: the relay holding the machine is
            // itself evidence it is up, because the relay only holds a machine that dialled in.
            // Every route worth trying makes it reachable — an address derived from the machine key
            // is one the App can *try* — while being alive requires something to have answered.
            // The relay holding the machine is reachable with no address at all: it is the relay's
            // own answer about what it is carrying, and it is the one fact that does not need a
            // route this App can name.
            // The same rule as the LAN: an address this App has is a claim until something answers
            // at it. What the relay *holding* the machine is not a claim — the machine dialled in —
            // which is why that alone is reachability.
            const carried = carrying(machineId);
            const candidates = orderedCandidates(machineId, candidateInputsFor(state, machineId, { now, routes: ['relay'] }));
            if (!carried && candidates.length === 0) {
                return null;
            }
            // The relay holding the machine is evidence about the *relay's* connection to it, which
            // our socket's state does not change. A hub that is reconnecting is this side's
            // interface having a bad moment; the machine is still dialled in and its HTTP route is
            // still there. Only an address that never answered, or one the relay says it no longer
            // holds, is a reason to call the channel unavailable.
            //
            // A stream this device asked for and the relay would not open is a different fact. It
            // is the one transport a daemon channel can *send* on, so while it sits in its reconnect
            // backoff the channel cannot carry that machine's messages at all — however healthy the
            // hub looks and however emphatic the directory is. Reporting reachability anyway is what
            // kept an outbox retrying the relay while the server sat idle. The backoff is the
            // evidence's clock: the channel returns the moment the stream does. And it is the
            // per-machine stream being consulted, not the hub — a hub that is reconnecting is
            // handled above.
            const streamRetrying = state.daemonSockets[`${machineId}:relay`]?.phase === 'retrying';
            const answered = (!streamRetrying && carried) || candidates.some((candidate) => answeredAt(state, candidate));
            return { reachable: answered, alive: answered };
        },
        session: (sessionId, machineId, now) => {
            const answered = state.daemonSessionList[sessionId];
            if (answered?.via === 'relay' && answered.origin !== 'server') {
                return { reaching: ownerReportsPresent(answered, now), fromOwner: true, seenAt: answered.at };
            }
            const entry = machineId ? state.relayDirectory[machineId] : undefined;
            const published = entry?.sessions.find((session) =>
                session.happySessionId === sessionId
                || session.sessionUid === sessionId
                || session.tag === sessionId);
            if (entry && published && published.origin !== 'server') {
                // The relay republishes the machine's own summary verbatim, so this is the same
                // answer from the same party, carried rather than inferred. An imported row is the
                // machine's catalog, not its process, and says nothing about the owner.
                return { reaching: ownerReportsPresent(published, now), fromOwner: true, seenAt: entry.at };
            }
            if (machineId && heldSocket(state, machineId, 'relay')) {
                return { reaching: true };
            }
            return null;
        },
    };
}

/**
 * Every channel this device has switched on, in the order it prefers them.
 *
 * Order is the whole of the priority: the resolver takes the first channel that is reaching the
 * session, so this list *is* the policy, and the setting that holds it is the one this device has
 * always used to choose where its traffic goes.
 *
 * Built per call from the state handed in, which is cheap but not free — the drivers close over
 * nothing, so callers on a hot path are expected to hold the result for as long as their state and
 * priority are unchanged.
 */
export function channelDrivers(state: ChannelState, priority: readonly SessionChannel[]): ChannelDriver[] {
    const drivers: Record<SessionChannel, ChannelDriver> = {
        server: serverDriver(state),
        lan: lanDriver(state),
        relay: relayDriver(state),
    };
    return normalizeChannelPriority([...priority]).map((channel) => drivers[channel]);
}
