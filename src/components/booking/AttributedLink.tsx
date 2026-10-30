"use client";

import Link from "next/link";
import { withAttribution } from "@/lib/booking-runtime";
import { useLocationSearch } from "@/lib/use-location-search";

/** Internal link that carries the landing page's campaign parameters (from the URL, never stored). */
export function AttributedLink({ href, children, ...rest }: React.ComponentProps<typeof Link> & { href: string }) {
  const search = useLocationSearch();
  return (
    <Link href={withAttribution(href, search)} {...rest}>
      {children}
    </Link>
  );
}
