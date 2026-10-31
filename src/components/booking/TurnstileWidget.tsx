"use client";

import { useEffect, useRef, useState } from "react";

type TurnstileApi = {
  render: (element: HTMLElement, options: Record<string, unknown>) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

function loadScript(): Promise<TurnstileApi> {
  return new Promise((resolve, reject) => {
    if (window.turnstile) return resolve(window.turnstile);
    let script = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    if (!script) {
      script = document.createElement("script");
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    script.addEventListener("load", () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile unavailable"))));
    script.addEventListener("error", () => reject(new Error("Turnstile unavailable")));
  });
}

/**
 * Cloudflare Turnstile check for the checkout form. Rendered only when the build carries a site key
 * (NEXT_PUBLIC_TURNSTILE_SITE_KEY). Tokens are single use: bump `resetSignal` after every checkout
 * attempt that did not redirect to Stripe.
 */
export function TurnstileWidget({ siteKey, onToken, resetSignal }: { siteKey: string; onToken: (token: string | null) => void; resetSignal: number }) {
  const container = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const callback = useRef(onToken);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    callback.current = onToken;
  }, [onToken]);

  useEffect(() => {
    let alive = true;
    loadScript()
      .then((api) => {
        if (!alive || !container.current || widgetId.current) return;
        widgetId.current = api.render(container.current, {
          sitekey: siteKey,
          action: "checkout",
          size: "flexible",
          callback: (token: string) => {
            setUnavailable(false);
            callback.current(token);
          },
          "expired-callback": () => callback.current(null),
          "error-callback": () => {
            setUnavailable(true);
            callback.current(null);
          },
        });
      })
      .catch(() => {
        if (alive) setUnavailable(true);
        callback.current(null);
      });
    return () => {
      alive = false;
      if (widgetId.current && window.turnstile) window.turnstile.remove(widgetId.current);
      widgetId.current = null;
    };
  }, [siteKey]);

  useEffect(() => {
    if (resetSignal > 0 && widgetId.current && window.turnstile) {
      window.turnstile.reset(widgetId.current);
      callback.current(null);
    }
  }, [resetSignal]);

  return (
    <>
      <div ref={container} className="mt-4" data-testid="turnstile" />
      {unavailable && (
        <p role="status" className="mt-2 text-sm text-gray-700" data-testid="turnstile-unavailable">
          The security check could not load, so payment is paused. Please allow challenges.cloudflare.com (some content blockers stop it) or reload the page. No payment has been taken.
        </p>
      )}
    </>
  );
}
