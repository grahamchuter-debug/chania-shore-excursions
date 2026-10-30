/**
 * Minimal in-memory Stripe for Worker tests. Webhook signing uses the real Stripe library so
 * signature verification is exercised exactly as in production.
 */
import Stripe from "stripe";
import type { StripeClient } from "../src/stripe";

export const TEST_WEBHOOK_SECRET = "whsec_unit_test_only";

type Session = {
  id: string;
  object: "checkout.session";
  url: string;
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  payment_intent: string | null;
  client_reference_id: string | null;
  metadata: Record<string, string>;
  amount_total: number;
  currency: string;
  customer_details: { email: string | null; phone: string | null; name: string | null } | null;
  expires_at: number;
  success_url: string;
  cancel_url: string;
  line_items: Array<{ quantity: number; price_data: { unit_amount: number; product_data: { name: string } } }>;
};

export type FakeStripe = {
  client: StripeClient;
  sessions: Map<string, Session>;
  createCalls: Array<{ params: Record<string, unknown>; idempotencyKey?: string }>;
  refunds: Array<{ id: string; payment_intent: string; amount: number }>;
  failNextCreate: () => void;
  failNextRefund: () => void;
  complete: (sessionId: string) => Session;
  event: (type: string, object: unknown, id?: string) => { payload: string; signature: string; id: string };
};

const signer = new Stripe("sk_test_signer_only");

export function createFakeStripe(): FakeStripe {
  const sessions = new Map<string, Session>();
  const byIdempotency = new Map<string, string>();
  const createCalls: FakeStripe["createCalls"] = [];
  const refunds: FakeStripe["refunds"] = [];
  let failCreate = false;
  let failRefund = false;
  let counter = 0;

  const client = {
    checkout: {
      sessions: {
        async create(params: Record<string, unknown>, options?: { idempotencyKey?: string }) {
          createCalls.push({ params, idempotencyKey: options?.idempotencyKey });
          if (failCreate) {
            failCreate = false;
            throw new Error("Simulated Stripe API outage");
          }
          if (options?.idempotencyKey && byIdempotency.has(options.idempotencyKey)) {
            return sessions.get(byIdempotency.get(options.idempotencyKey)!)!;
          }
          const expiresAt = Number(params.expires_at);
          if (expiresAt * 1000 - Date.now() < 30 * 60_000) {
            throw new Error("expires_at must be at least 30 minutes in the future");
          }
          counter += 1;
          const id = `cs_test_fake_${counter}`;
          const lineItems = params.line_items as Session["line_items"];
          const session: Session = {
            id,
            object: "checkout.session",
            url: `https://checkout.stripe.com/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            payment_intent: null,
            client_reference_id: (params.client_reference_id as string) ?? null,
            metadata: (params.metadata as Record<string, string>) ?? {},
            amount_total: lineItems.reduce((sum, li) => sum + li.quantity * li.price_data.unit_amount, 0),
            currency: "eur",
            customer_details: null,
            expires_at: expiresAt,
            success_url: params.success_url as string,
            cancel_url: params.cancel_url as string,
            line_items: lineItems,
          };
          sessions.set(id, session);
          if (options?.idempotencyKey) byIdempotency.set(options.idempotencyKey, id);
          return session;
        },
        async retrieve(id: string) {
          const session = sessions.get(id);
          if (!session) throw new Error(`No such checkout.session: ${id}`);
          return session;
        },
        async expire(id: string) {
          const session = sessions.get(id);
          if (!session) throw new Error(`No such checkout.session: ${id}`);
          if (session.status !== "open") throw new Error("Only open sessions can be expired");
          session.status = "expired";
          return session;
        },
      },
    },
    refunds: {
      async create(params: { payment_intent: string }) {
        if (failRefund) {
          failRefund = false;
          throw new Error("Simulated refund failure");
        }
        const session = [...sessions.values()].find((s) => s.payment_intent === params.payment_intent);
        const refund = { id: `re_test_fake_${refunds.length + 1}`, payment_intent: params.payment_intent, amount: session?.amount_total ?? 0 };
        refunds.push(refund);
        return { ...refund, status: "succeeded", object: "refund" };
      },
    },
    webhooks: signer.webhooks,
  } as unknown as StripeClient;

  return {
    client,
    sessions,
    createCalls,
    refunds,
    failNextCreate: () => {
      failCreate = true;
    },
    failNextRefund: () => {
      failRefund = true;
    },
    complete(sessionId: string) {
      const session = sessions.get(sessionId)!;
      session.status = "complete";
      session.payment_status = "paid";
      session.payment_intent = session.payment_intent ?? `pi_test_fake_${sessionId.split("_").pop()}`;
      session.customer_details = { email: "cardholder@example.com", phone: null, name: "Card Holder" };
      return session;
    },
    event(type: string, object: unknown, id?: string) {
      counter += 1;
      const eventId = id ?? `evt_test_fake_${counter}`;
      const payload = JSON.stringify({
        id: eventId,
        object: "event",
        type,
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        api_version: "2025-01-01",
        data: { object },
      });
      const signature = signer.webhooks.generateTestHeaderString({ payload, secret: TEST_WEBHOOK_SECRET });
      return { payload, signature, id: eventId };
    },
  };
}
