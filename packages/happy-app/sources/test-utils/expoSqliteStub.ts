/**
 * Stands in for `expo-sqlite` under vitest.
 *
 * `sessionCacheDB` imports expo-sqlite, which imports react-native — a Flow-typed package Rollup
 * cannot parse, so merely importing anything that reaches the cache module failed to even load:
 * `messageCache.test.ts` reported a parse error on `react-native/index.js` and ran zero tests,
 * which left the cache with no coverage at all.
 *
 * Most tests drive `MemorySessionCacheDB` through `overrideSessionCacheDB`. A test that needs the
 * real SQL statement path can install a SQLite implementation through `overrideExpoSqliteForTests`
 * (the SQLite-path test backs it with Node's built-in `node:sqlite`); without one, opening a
 * database still throws rather than silently exercising a fake.
 */

type TestSqliteDatabaseFactory = () => unknown | Promise<unknown>;

let databaseFactory: TestSqliteDatabaseFactory | null = null;

/** Test seam for exercising `ExpoSQLiteSessionCacheDB` against a real SQLite engine. */
export function overrideExpoSqliteForTests(factory: TestSqliteDatabaseFactory | null): void {
    databaseFactory = factory;
}

export async function openDatabaseAsync(): Promise<unknown> {
    if (!databaseFactory) {
        throw new Error(
            'expo-sqlite is stubbed in tests; use MemorySessionCacheDB via overrideSessionCacheDB'
        );
    }
    return await databaseFactory();
}
