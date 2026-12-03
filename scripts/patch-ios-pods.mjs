#!/usr/bin/env node
/**
 * RevenueCat 5.55.3 does not compile with Xcode 27's Swift compiler:
 *
 *   PaywallColor.swift:57: error: invalid redeclaration of synthesized memberwise
 *   'init(stringRepresentation:)'
 *
 * Declaring an initializer in the type body suppresses the synthesized memberwise initializer.
 * The real designated initializer stays in the private extension at the bottom of the file.
 *
 * `pod install` recreates ios/ (which is generated and gitignored), so run this after installing
 * pods and before building:
 *
 *   node scripts/patch-ios-pods.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(
    repoRoot,
    'packages/happy-app/ios/Pods/RevenueCat/Sources/Paywalls/PaywallColor.swift',
);

if (!fs.existsSync(file)) {
    console.log('[patch-ios-pods] RevenueCat Pods are not installed; nothing to patch.');
    process.exit(0);
}

const source = fs.readFileSync(file, 'utf8');
if (source.includes('memberwiseInitSuppressed')) {
    console.log('[patch-ios-pods] RevenueCat is already patched.');
    process.exit(0);
}

const anchor = '    fileprivate var _underlyingColor: (any Sendable)?\n';
if (!source.includes(anchor)) {
    console.error('[patch-ios-pods] unexpected PaywallColor.swift shape; refusing to patch.');
    process.exit(1);
}

const injection = `${anchor}
    // Xcode 27 synthesizes a memberwise initializer that collides with
    // init(stringRepresentation:). Any initializer declared here suppresses it; the real
    // designated initializer remains in the private extension below.
    private init(memberwiseInitSuppressed: Void = ()) {
        self.stringRepresentation = ""
        self._underlyingColor = nil
    }
`;

fs.writeFileSync(file, source.replace(anchor, injection));
console.log('[patch-ios-pods] patched RevenueCat PaywallColor.swift for Xcode 27.');
