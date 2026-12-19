import * as React from 'react';
import { ItemList } from '@/components/ItemList';
import { MachineGitAuthorizationSection, type MachineGitAuthorizationRow } from '@/components/MachineGitAuthorization';
import type { GitProviderId } from '@/sync/gitProviders/types';

const CONNECTED: Record<GitProviderId, MachineGitAuthorizationRow> = {
    github: {
        connected: true,
        account: 'octocat',
        loading: false,
        busy: false,
        authorized: true,
        error: null,
    },
    bitbucket: {
        connected: true,
        account: 'gnap',
        loading: false,
        busy: false,
        authorized: false,
        error: null,
    },
};

export default React.memo(function GitAuthorizationFixtureScreen() {
    const [rows, setRows] = React.useState(CONNECTED);

    const handleToggle = React.useCallback((provider: GitProviderId, authorized: boolean) => {
        setRows((current) => ({
            ...current,
            [provider]: { ...current[provider], authorized },
        }));
    }, []);

    return (
        <ItemList testID="machine-git-authorization-fixture">
            <MachineGitAuthorizationSection
                rows={rows}
                hasMachineKey
                keyLoading={false}
                onToggle={handleToggle}
            />
        </ItemList>
    );
});
