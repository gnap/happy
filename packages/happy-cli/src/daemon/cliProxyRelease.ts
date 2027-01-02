/**
 * Pinned upstream CLIProxyAPI release metadata for managed deployment.
 *
 * The binary is an external, security-sensitive machine dependency. Its version, asset names,
 * and SHA-256 values are compiled into the Happy CLI release and updated explicitly rather than
 * following an unpinned "latest" release at install time.
 */

export const CLI_PROXY_RELEASE_VERSION = '8.2.0';

export type CliProxyReleaseTarget =
    | 'darwin-aarch64'
    | 'darwin-x64'
    | 'linux-aarch64'
    | 'linux-x64';

export type CliProxyPinnedAsset = {
    target: CliProxyReleaseTarget;
    asset: string;
    sha256: string;
};

const RELEASE_BASE_URL = `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${CLI_PROXY_RELEASE_VERSION}`;

export const CLI_PROXY_PINNED_RELEASE: Record<CliProxyReleaseTarget, CliProxyPinnedAsset> = {
    'darwin-aarch64': {
        target: 'darwin-aarch64',
        asset: `CLIProxyAPI_${CLI_PROXY_RELEASE_VERSION}_darwin_aarch64.tar.gz`,
        sha256: 'd882f85dfd0c3d37c4cb25d64abe2567d2cb36d23a397c0ea1673e9b96add385',
    },
    'darwin-x64': {
        target: 'darwin-x64',
        asset: `CLIProxyAPI_${CLI_PROXY_RELEASE_VERSION}_darwin_amd64.tar.gz`,
        sha256: 'b290fd1361e04eee118649d58b3125f954f431bcc9a9e0d908a9575c01674ba6',
    },
    'linux-aarch64': {
        target: 'linux-aarch64',
        asset: `CLIProxyAPI_${CLI_PROXY_RELEASE_VERSION}_linux_aarch64.tar.gz`,
        sha256: 'b50e4f3d5889d5762c90e5ab1e5f132475e446522f1bfa6a0a79d1a44e3a0d66',
    },
    'linux-x64': {
        target: 'linux-x64',
        asset: `CLIProxyAPI_${CLI_PROXY_RELEASE_VERSION}_linux_amd64.tar.gz`,
        sha256: 'e8cab3bb4478fbc44ada97e7573e4490646943543eb53a21facde8c96b6ccd4a',
    },
};

/** The pinned target for a Node platform/architecture pair, or null when unsupported. */
export function cliProxyTargetFor(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): CliProxyReleaseTarget | null {
    if (platform === 'darwin') {
        if (arch === 'arm64') return 'darwin-aarch64';
        if (arch === 'x64') return 'darwin-x64';
        return null;
    }
    if (platform === 'linux') {
        if (arch === 'arm64') return 'linux-aarch64';
        if (arch === 'x64') return 'linux-x64';
        return null;
    }
    return null;
}

export function cliProxyReleaseAsset(target: CliProxyReleaseTarget): CliProxyPinnedAsset {
    return CLI_PROXY_PINNED_RELEASE[target];
}

/** Default download URL for a pinned target, or with an explicit release base URL override. */
export function cliProxyReleaseUrl(
    target: CliProxyReleaseTarget,
    baseUrl: string | undefined = process.env.HAPPY_CLIPROXY_RELEASE_BASE_URL,
    asset: string = cliProxyReleaseAsset(target).asset,
): string {
    const base = baseUrl?.trim() || RELEASE_BASE_URL;
    return `${base.replace(/\/+$/, '')}/${asset}`;
}

export function cliProxyReleaseBaseUrlFor(url: string): 'github-release' | 'mirror' {
    return url.startsWith(`${RELEASE_BASE_URL}/`) ? 'github-release' : 'mirror';
}
