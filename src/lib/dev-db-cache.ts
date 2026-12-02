type Disconnectable = { $disconnect(): Promise<void> };

export type DevDatabaseCache<T> = {
  client?: T;
  identity?: readonly unknown[];
};

export function developmentDatabase<T extends Disconnectable>(
  cache: DevDatabaseCache<T>,
  identity: readonly unknown[],
  create: () => T,
): T {
  if (cache.client && cache.identity?.length === identity.length &&
    cache.identity.every((value, index) => Object.is(value, identity[index]))) {
    return cache.client;
  }

  const previous = cache.client;
  const client = create();
  cache.client = client;
  cache.identity = identity;
  if (previous) {
    void previous.$disconnect().catch(() => {
      console.warn("A retired database connection pool could not be closed.");
    });
  }
  return client;
}
