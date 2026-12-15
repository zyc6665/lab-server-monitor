const revisions = new WeakMap<object, number>();

export function collectionRevision(db: object): number {
  return revisions.get(db) ?? 0;
}

export function collectionCommitted(db: object): void {
  revisions.set(db, collectionRevision(db) + 1);
}
