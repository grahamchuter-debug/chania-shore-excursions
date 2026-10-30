"use client";

import { useEffect } from "react";

/**
 * Booking pages start at the top. Client-side navigation from a scrolled page can keep a small
 * scroll offset that Next.js treats as "already in view", leaving the H1 under the sticky header.
 */
export function ScrollToTopOnEnter() {
  useEffect(() => {
    if (!window.location.hash && window.scrollY > 0) window.scrollTo(0, 0);
  }, []);
  return null;
}
