type LibrarySyncRequestListener = (serverId: string) => void;

const listeners = new Set<LibrarySyncRequestListener>();

/** Work that saw the library change but can't settle it alone (one album can't tell a moved track from a deleted one) asks for a library sync here. */
export function subscribeLibrarySyncRequests(listener: LibrarySyncRequestListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestLibrarySync(serverId: string): void {
  for (const listener of listeners) listener(serverId);
}
