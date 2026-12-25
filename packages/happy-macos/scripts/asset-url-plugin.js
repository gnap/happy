// Rewrites Metro's asset server path for files outside the project root.
// `/assets/../happy-app/...` would be normalized by clients to `/happy-app/...`;
// percent-encoding the `..` segment keeps it inside Metro's /assets/ route.
module.exports = function rewriteExternalAssetUrl(asset) {
    const location = asset.httpServerLocation;
    if (typeof location === 'string' && location.startsWith('/assets/../')) {
        // Shared assets live one level above the macos project (../happy-app/...).
        // A path segment containing `..` is normalized away by both the dev HTTP
        // client and the release resource loader, and percent-encoding the slash
        // produces a directory name (`..%2F...`) the release loader cannot open.
        // Use a normal, safe directory name instead: the dev server maps it back
        // to the shared source tree (see metro.config.js), and the release asset
        // writer lays it out under Resources/assets/_external/....
        const relative = location.slice('/assets/../'.length);
        asset.httpServerLocation = '/assets/_external/' + relative;
    }
    return asset;
};
