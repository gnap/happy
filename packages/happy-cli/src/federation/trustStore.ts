/**
 * The links this daemon has accepted.
 *
 * A file rather than the server's machine metadata: the server has no federation concept, and the
 * daemon must keep working when the server does not. It contains public keys only; the private
 * halves are derived from the machine key and never leave the daemon.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { logger } from '@/ui/logger';
import { writeFileAtomic } from '@/bridge/store';
import { federationDir, trustFile } from './paths';
import type { FederationLink, FederationTrustFile } from './types';

export class FederationTrustStore {
    private links = new Map<string, FederationLink>();

    constructor(private readonly file: string = trustFile()) {}

    load(): void {
        this.links.clear();
        if (!existsSync(this.file)) return;
        try {
            const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<FederationTrustFile>;
            if (!parsed || parsed.v !== 1 || !parsed.links || typeof parsed.links !== 'object') return;
            for (const [tag, raw] of Object.entries(parsed.links)) {
                const link = asLink(raw);
                if (link) this.links.set(tag, link);
            }
        } catch (error) {
            logger.warn('[federation] could not read trust store', { error: String(error) });
        }
    }

    list(): FederationLink[] {
        return [...this.links.values()].sort((a, b) => a.linkedAt - b.linkedAt);
    }

    get(tag: string): FederationLink | null {
        return this.links.get(tag) ?? null;
    }

    upsert(link: FederationLink): FederationLink {
        this.links.set(link.tag, link);
        this.persist();
        return link;
    }

    remove(tag: string): boolean {
        const existed = this.links.delete(tag);
        if (existed) this.persist();
        return existed;
    }

    update(tag: string, patch: Partial<FederationLink>): FederationLink | null {
        const current = this.links.get(tag);
        if (!current) return null;
        const next = { ...current, ...patch };
        this.links.set(tag, next);
        this.persist();
        return next;
    }

    private persist(): void {
        try {
            mkdirSync(dirname(this.file), { recursive: true });
            const body: FederationTrustFile = {
                v: 1,
                links: Object.fromEntries(this.links),
            };
            writeFileAtomic(this.file, JSON.stringify(body, null, 2));
        } catch (error) {
            // A link that could not be written is still usable this run; the next start asks the App
            // to link again. Refusing the request outright would be worse than that.
            logger.warn('[federation] could not persist trust store', { error: String(error) });
        }
    }
}

export function ensureFederationDir(): void {
    mkdirSync(federationDir(), { recursive: true });
}

function asLink(raw: unknown): FederationLink | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as Partial<FederationLink>;
    if (typeof value.linkId !== 'string' || value.linkId.length === 0) return null;
    if (typeof value.machineId !== 'string' || value.machineId.length === 0) return null;
    if (typeof value.tag !== 'string' || value.tag.length === 0) return null;
    if (typeof value.signPublicKey !== 'string' || value.signPublicKey.length === 0) return null;
    if (typeof value.boxPublicKey !== 'string' || value.boxPublicKey.length === 0) return null;
    if (typeof value.relayUrl !== 'string' || value.relayUrl.length === 0) return null;
    if (value.state !== 'pending' && value.state !== 'active' && value.state !== 'error') return null;
    return {
        linkId: value.linkId,
        machineId: value.machineId,
        tag: value.tag,
        signPublicKey: value.signPublicKey,
        boxPublicKey: value.boxPublicKey,
        relayUrl: value.relayUrl.replace(/\/+$/, ''),
        ...(typeof value.name === 'string' && value.name.length > 0 ? { name: value.name } : {}),
        scope: 'all',
        linkedAt: typeof value.linkedAt === 'number' ? value.linkedAt : Date.now(),
        state: value.state,
        ...(typeof value.lastHelloAt === 'number' ? { lastHelloAt: value.lastHelloAt } : {}),
        ...(typeof value.lastError === 'string' ? { lastError: value.lastError } : {}),
    };
}
