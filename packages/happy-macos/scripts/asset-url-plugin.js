// Rewrites Metro's asset server path for files outside the project root.
// `/assets/../happy-app/...` would be normalized by clients to `/happy-app/...`;
// percent-encoding the `..` segment keeps it inside Metro's /assets/ route.
module.exports = function rewriteExternalAssetUrl(asset) {
    const location = asset.httpServerLocation;
    if (typeof location === 'string' && location.startsWith('/assets/../')) {
        const relativeDir = location.slice('/assets/'.length);
        asset.httpServerLocation = '/assets/' + encodeURIComponent(relativeDir);
    }
    return asset;
};
