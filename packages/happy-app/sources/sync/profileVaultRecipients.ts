/** Last verified profile-vault recipient per machine (daemon key announcement). */
export type ProfileVaultRecipient = {
    machineId: string;
    tag: string;
    vaultPublicKey: string;
    proof: string;
};

/** Cache one daemon's advertised vault key, replacing a rotated key. Returns whether it changed. */
export function rememberProfileVaultRecipient(
    recipients: Map<string, ProfileVaultRecipient>,
    recipient: ProfileVaultRecipient,
): boolean {
    const previous = recipients.get(recipient.machineId);
    if (previous
        && previous.tag === recipient.tag
        && previous.vaultPublicKey === recipient.vaultPublicKey
        && previous.proof === recipient.proof) {
        return false;
    }
    recipients.set(recipient.machineId, recipient);
    return true;
}

/**
 * Drop recipients that an authoritative machine list no longer contains. Only identities known
 * before the request are considered, so a machine learned while the request was in flight is not
 * discarded by a stale response.
 */
export function pruneProfileVaultRecipients(
    recipients: Map<string, ProfileVaultRecipient>,
    validMachineIds: ReadonlySet<string>,
    candidateMachineIds: ReadonlySet<string>,
): string[] {
    const removed: string[] = [];
    for (const machineId of candidateMachineIds) {
        if (validMachineIds.has(machineId)) continue;
        if (recipients.delete(machineId)) removed.push(machineId);
    }
    return removed;
}
