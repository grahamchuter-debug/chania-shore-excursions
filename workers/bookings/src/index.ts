/**
 * Chania scheduled-departure booking Worker (Ancient Aptera & Chania Old Town).
 *
 * Stripe TEST only on this branch: LIVE_PAYMENTS_CODE_ENABLED is false, so PAYMENTS_MODE=live
 * cannot take payments until the code flag is changed and reviewed.
 */
import { corsHeaders, jsonResponse, withCors } from "./cors";
import { runScheduledJobs } from "./cron";
import { includeTestDepartures, workerRuntime } from "./catalogue";
import { handleAdminRequest, isAdminPath } from "./routes/admin";
import { handleAvailability } from "./routes/availability";
import { handleCreateCheckout } from "./routes/checkout";
import { handleOperatorConfirm, handleOperatorDecline, handleReleaseTestHolds, handleTestEmail } from "./routes/operator";
import { emailDeliveryMode } from "./email";
import { turnstileEnforced } from "./turnstile";
import { abuseProtectionEnabled } from "./abuse";
import { holdGraceMs, stagingHoldTtlMs } from "./hold-timing";
import { handleOperatorReviewAction, handleOperatorReviewPage } from "./routes/operator-review";
import { handleSupplierDeparturesAction, handleSupplierDeparturesPage } from "./routes/supplier-departures";
import { handleGetCheckoutSession } from "./routes/session";
import { handleStripeWebhook } from "./routes/webhook";
import { isLiveStripeSecret } from "./stripe-guard";

const worker = {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Admin is same-origin HTML only: no CORS headers, ever.
    if (isAdminPath(url.pathname)) {
      return handleAdminRequest(request, env);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(env, request) });
    }

    if (url.pathname === "/health") {
      const mode = String(env.PAYMENTS_MODE ?? "off");
      return withCors(
        jsonResponse({
          ok: true,
          service: "chania-bookings",
          mode,
          runtime: workerRuntime(env),
          testDepartures: includeTestDepartures(env),
          emailDelivery: emailDeliveryMode(env),
          emailBinding: Boolean(env.EMAIL),
          abuseProtection: abuseProtectionEnabled(env),
          rateLimitBindings: [env.RL_AVAILABILITY_IP, env.RL_CHECKOUT_IP, env.RL_CHECKOUT_EMAIL].filter(Boolean).length,
          turnstile: turnstileEnforced(env) ? "enforce" : "off",
          holdGraceMinutes: holdGraceMs(env) / 60_000,
          stagingHoldTtlSeconds: (stagingHoldTtlMs(env) ?? 0) / 1000 || null,
          liveKeyPresent: isLiveStripeSecret(env.STRIPE_SECRET_KEY),
          liveKeyRejected: mode !== "live" && isLiveStripeSecret(env.STRIPE_SECRET_KEY),
        }),
        env,
        request,
      );
    }

    let response: Response;
    try {
      response = await routeApiRequest(request, env, url, ctx);
    } catch (err) {
      console.error(
        JSON.stringify({ unhandled_route_error: true, path: url.pathname, error: err instanceof Error ? err.name : "unknown" }),
      );
      response = jsonResponse({ ok: false, code: "INTERNAL", message: "Something went wrong. Please try again." }, 500);
    }
    return withCors(response, env, request);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledJobs(env).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;

export default worker;

function routeApiRequest(request: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /api/bookings/availability":
      return handleAvailability(request, env);
    case "POST /api/bookings/checkout":
      return handleCreateCheckout(request, env);
    case "GET /api/bookings/session":
      return handleGetCheckoutSession(request, env);
    case "POST /api/stripe/webhook":
      return handleStripeWebhook(request, env, ctx);
    case "POST /api/bookings/operator/confirm":
      return handleOperatorConfirm(request, env);
    case "POST /api/bookings/operator/decline":
      return handleOperatorDecline(request, env);
    case "POST /api/bookings/operator/release-test-holds":
      return handleReleaseTestHolds(request, env);
    case "POST /api/bookings/operator/test-email":
      return handleTestEmail(request, env);
    case "GET /operator/review":
      return handleOperatorReviewPage(request, env);
    case "POST /operator/review/action":
      return handleOperatorReviewAction(request, env);
    case "GET /supplier/departures":
      return handleSupplierDeparturesPage(request, env);
    case "POST /supplier/departures/action":
      return handleSupplierDeparturesAction(request, env);
    default:
      return Promise.resolve(jsonResponse({ ok: false, code: "NOT_FOUND", message: "Unknown route." }, 404));
  }
}
