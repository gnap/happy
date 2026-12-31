import type { Session } from './storageTypes';
import type { AIBackendProfile, SmartProfileGroup } from './settings';
import { validateProfileForAgent } from './settings';
import { agentKindFromFlavor, getBuiltInProfile } from './profileUtils';

export type SmartProfileHarness = 'claude' | 'codex' | 'agy';

/** The Smart Profile harness for a session/agent kind, or undefined when it is out of scope. */
export function smartProfileHarnessForAgent(agent: string | null | undefined): SmartProfileHarness | undefined {
    switch (agent) {
        case 'claude':
            return 'claude';
        case 'codex':
            return 'codex';
        case 'agy':
        case 'antigravity':
            return 'agy';
        default:
            return undefined;
    }
}

export function resolveSmartProfileMemberProfile(
    profileId: string,
    customProfiles: readonly AIBackendProfile[],
): AIBackendProfile | null {
    return customProfiles.find((profile) => profile.id === profileId) ?? getBuiltInProfile(profileId);
}

export function smartProfileMemberProfiles(
    group: SmartProfileGroup,
    customProfiles: readonly AIBackendProfile[],
): AIBackendProfile[] {
    return group.memberProfileIds
        .map((profileId) => resolveSmartProfileMemberProfile(profileId, customProfiles))
        .filter((profile): profile is AIBackendProfile => profile !== null);
}

export function smartProfileMembersCompatibleWithAgent(
    group: SmartProfileGroup,
    agent: string | null | undefined,
    customProfiles: readonly AIBackendProfile[],
): AIBackendProfile[] {
    if (!agent) return [];
    return smartProfileMemberProfiles(group, customProfiles)
        .filter((profile) => validateProfileForAgent(profile, agent as Parameters<typeof validateProfileForAgent>[1]));
}

export type SmartProfileChoice = {
    group: SmartProfileGroup;
    members: AIBackendProfile[];
    available: boolean;
    reason?: string;
};

/**
 * Smart Profile groups the picker may show for this agent. A group with no compatible member
 * stays visible as unavailable so a broken group is discoverable rather than silently missing.
 */
export function getSmartProfileChoices(
    groups: readonly SmartProfileGroup[],
    agent: string | null | undefined,
    customProfiles: readonly AIBackendProfile[],
): SmartProfileChoice[] {
    const harness = smartProfileHarnessForAgent(agent);
    if (!harness || !agent) return [];
    return groups
        .filter((group) => (group.harness ?? harness) === harness)
        .map((group) => {
            const members = smartProfileMembersCompatibleWithAgent(group, agent, customProfiles);
            if (group.enabled === false) {
                return { group, members, available: false, reason: 'disabled' };
            }
            if (members.length === 0) {
                return { group, members, available: false, reason: 'no-members' };
            }
            return { group, members, available: true };
        });
}

export function findSmartProfileGroup(
    groups: readonly SmartProfileGroup[],
    smartProfileId: string | null | undefined,
): SmartProfileGroup | null {
    if (!smartProfileId) return null;
    return groups.find((group) => group.id === smartProfileId) ?? null;
}

/**
 * The Smart Profile id a message should carry, or null when the session is not currently using a
 * usable group for its harness. A deleted, disabled or mismatched group stops routing instead of
 * being sent as a stale id.
 */
export function resolveMessageSmartProfileId(
    session: Pick<Session, 'smartProfileId'> & {
        metadata?: { flavor?: string | null; currentSmartProfileId?: string | null } | null;
    },
    groups: readonly SmartProfileGroup[],
    customProfiles: readonly AIBackendProfile[],
): string | null {
    const candidate = session.smartProfileId !== undefined
        ? session.smartProfileId
        : (session.metadata?.currentSmartProfileId ?? null);
    const group = findSmartProfileGroup(groups, candidate);
    if (!group || group.enabled === false) return null;
    const agent = agentKindFromFlavor(session.metadata?.flavor);
    const harness = smartProfileHarnessForAgent(agent);
    if (!harness) return null;
    if (group.harness && group.harness !== harness) return null;
    if (smartProfileMembersCompatibleWithAgent(group, agent, customProfiles).length === 0) return null;
    return group.id;
}

/** Whether a group is valid enough to publish in the vault and route sessions. */
export function isSmartProfileGroupValid(
    group: SmartProfileGroup,
    customProfiles: readonly AIBackendProfile[],
): boolean {
    if (!group.name.trim() || !group.harness) return false;
    const members = smartProfileMemberProfiles(group, customProfiles);
    if (members.length !== group.memberProfileIds.length || members.length === 0) return false;
    return members.every((profile) => validateProfileForAgent(profile, group.harness!));
}

/** Normalize a group before publishing it in the vault: drop stale members and reuse priority order. */
export function vaultSmartProfileGroups(
    groups: readonly SmartProfileGroup[],
    customProfiles: readonly AIBackendProfile[],
): SmartProfileGroup[] {
    const seenGroups = new Set<string>();
    const result: SmartProfileGroup[] = [];
    for (const group of groups) {
        if (seenGroups.has(group.id) || !group.name.trim() || !group.harness) continue;
        const seenMembers = new Set<string>();
        const memberProfileIds = group.memberProfileIds.filter((profileId) => {
            if (!profileId || seenMembers.has(profileId)) return false;
            const profile = resolveSmartProfileMemberProfile(profileId, customProfiles);
            if (!profile || !validateProfileForAgent(profile, group.harness!)) return false;
            seenMembers.add(profileId);
            return true;
        });
        if (memberProfileIds.length === 0) continue;
        seenGroups.add(group.id);
        result.push({
            id: group.id,
            name: group.name.trim(),
            harness: group.harness,
            memberProfileIds,
            strategy: group.strategy ?? 'priority',
            enabled: group.enabled !== false,
        });
    }
    return result;
}
