import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { getDb } from "./db";
import { warnIfStoredLastfmKeyNeedsPro } from "./features/settings/lib/lastfmProKey";
import { purgeStrandedServers } from "./features/sync/syncPrune";
import { carryGenreTree } from "./features/tags/lib/genreTreeCarry";
import { initLogger } from "./lib/logger";
import { logPreviousExit } from "./lib/previousExit";
import { ErrorBoundary } from "./ui/ErrorBoundary";

initLogger();
void logPreviousExit();

// Fire and forget, outside getDb's memo: a failed repair must not poison the database
// promise the whole app waits on, and there is nothing the user could do about it anyway.
void getDb()
  .then((db) => purgeStrandedServers(db))
  .catch((err: unknown) => console.error("startup: failed to purge removed servers:", err));

// Suppress WebKit's default context menu on non-input elements, custom menus are attached per-component.
document.addEventListener("contextmenu", (e) => {
  const t = e.target as Element;
  if (!t.closest("input, textarea, [contenteditable]")) e.preventDefault();
});

// Without these, uncaught async errors (rejected promises, errors outside React's
// render cycle) vanish silently, no log, no visible sign anything happened, which
// is indistinguishable from "the app just froze/crashed" from the user's side.
window.addEventListener("unhandledrejection", (e) => {
  console.error("Unhandled promise rejection:", e.reason);
});
window.addEventListener("error", (e) => {
  console.error("Uncaught error:", e.error ?? e.message);
});

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    },
  },
});

void getDb()
  .then((db) => carryGenreTree(db, queryClient))
  .catch((err: unknown) => console.error("startup: failed to carry renamed genre ids:", err));

void warnIfStoredLastfmKeyNeedsPro().catch((err: unknown) =>
  console.warn("startup: failed to check the Last.fm key:", err),
);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
