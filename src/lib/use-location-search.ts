"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** window.location.search on the client; "" while prerendering. */
export function useLocationSearch(): string {
  return useSyncExternalStore(subscribe, () => window.location.search, () => "");
}
