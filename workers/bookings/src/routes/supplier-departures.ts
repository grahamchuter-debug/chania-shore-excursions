import { formatHumanBookingDate } from "../../../../shared/world-booking";
import {
  commercialSeason,
  listSupplierDepartureResponses,
  recordSupplierDepartureAction,
  supplierAcceptanceDepartures,
  supplierStatusLabel,
} from "../supplier-acceptance";

const PAGE = {
  navy: "#12304f",
  border: "#d7e5f5",
  text: "#101828",
  muted: "#4a5565",
  white: "#ffffff",
  danger: "#991b1b",
} as const;

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function htmlPage(title: string, body: string, status = 200): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow, noarchive">
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#f6f8fb; color:${PAGE.text}; }
    .wrap { max-width:880px; margin:0 auto; padding:24px 16px 48px; }
    .card { background:${PAGE.white}; border:1px solid ${PAGE.border}; border-radius:16px; padding:24px; margin-bottom:16px; }
    h1 { margin:0 0 8px; font-size:1.55rem; color:${PAGE.navy}; }
    h2 { margin:0 0 12px; font-size:1.15rem; color:${PAGE.navy}; }
    .muted { color:${PAGE.muted}; font-size:0.95rem; line-height:1.55; }
    .row { border-top:1px solid ${PAGE.border}; padding:14px 0; }
    .label { font-size:0.72rem; letter-spacing:0.08em; text-transform:uppercase; color:${PAGE.muted}; }
    .actions { display:grid; gap:8px; margin-top:12px; }
    button, .btn { display:inline-block; padding:10px 14px; border-radius:999px; border:none; font-weight:700; cursor:pointer; text-decoration:none; }
    a.btn { background:${PAGE.navy}; color:${PAGE.white}; }
    .accept { background:${PAGE.navy}; color:${PAGE.white}; }
    .decline { background:${PAGE.danger}; color:${PAGE.white}; }
    .alt { background:${PAGE.white}; color:${PAGE.navy}; border:1px solid ${PAGE.border}; }
    textarea { width:100%; min-height:72px; margin-top:6px; padding:8px; box-sizing:border-box; }
  </style>
</head>
<body><div class="wrap">${body}</div></body>
</html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow, noarchive" },
  });
}

function portalToken(env: Env): string | null {
  if (String(env.PAYMENTS_MODE) === "live") return null;
  return env.OPERATOR_TOKEN?.trim() || env.OPERATOR_TEST_TOKEN?.trim() || null;
}

function tokenFrom(request: Request, form?: URLSearchParams): string {
  const url = new URL(request.url);
  return (form?.get("t") ?? url.searchParams.get("t") ?? "").trim();
}

function authorised(request: Request, env: Env, form?: URLSearchParams): boolean {
  const expected = portalToken(env);
  const given = tokenFrom(request, form);
  return Boolean(expected && given && given === expected);
}

async function readForm(request: Request): Promise<URLSearchParams> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) return new URLSearchParams(await request.text());
  return new URLSearchParams();
}

export async function handleSupplierDeparturesPage(request: Request, env: Env): Promise<Response> {
  if (String(env.PAYMENTS_MODE) === "live") {
    return htmlPage("Unavailable", `<div class="card"><h1>Supplier acceptance is closed in live mode</h1><p class="muted">Use the Access-protected admin.</p></div>`, 503);
  }
  if (!authorised(request, env)) {
    return htmlPage("Link unavailable", `<div class="card"><h1>Link unavailable</h1><p class="muted">This supplier acceptance link is invalid.</p></div>`, 403);
  }
  const token = tokenFrom(request);
  const responses = await listSupplierDepartureResponses(env);
  const groups = [
    {
      title: "2027 Ancient Aptera proposed departures",
      note: "These 16 dates are the priority 2027 programme. Please confirm availability, vehicle and guide, vehicle and guide costs, the minimum passenger requirement, and cancellation terms. Accepting a date does not open sale.",
      match: (id: string, date: string) => id.startsWith("APT-") && commercialSeason(date) === "2027",
    },
    {
      title: "2027 Agia Triada proposed departures",
      note: "These 2027 dates remain proposed. The proposed shared price is €154 per person, with four paying passengers as the proposed commercial minimum, subject to owner approval and your confirmation. Accepting a date does not open sale.",
      match: (id: string, date: string) => id.startsWith("AGT-") && commercialSeason(date) === "2027",
    },
    {
      title: "2028 proposed departures",
      note: "2028 dates are kept separate from the 2027 commercial target. Accepting a date does not open sale or take payment.",
      match: (id: string, date: string) => commercialSeason(date) === "2028",
    },
  ] as const;
  const sections = groups
    .map((group) => {
      const rows = supplierAcceptanceDepartures()
        .filter((d) => group.match(d.id, d.date))
        .map((d) => {
          const response = responses.get(d.id);
          return `<div class="row">
            <div class="label">${escapeHtml(d.id)} · ${escapeHtml(commercialSeason(d.date))} season</div>
            <p><strong>${escapeHtml(formatHumanBookingDate(d.date))}</strong> · ${escapeHtml(d.shipName)} · ${escapeHtml(d.portArrival)}–${escapeHtml(d.portDeparture)}</p>
            <p class="muted">${escapeHtml(supplierStatusLabel(response))}${response?.alternative_note ? ` — ${escapeHtml(response.alternative_note)}` : ""}</p>
            <form class="actions" method="POST" action="/supplier/departures/action">
              <input type="hidden" name="t" value="${escapeHtml(token)}">
              <input type="hidden" name="departureId" value="${escapeHtml(d.id)}">
              <button class="accept" name="action" value="accept" type="submit">Accept this departure</button>
              <button class="decline" name="action" value="decline" type="submit">Decline this departure</button>
              <label class="label" for="alt-${escapeHtml(d.id)}">Confirm details or propose an alternative</label>
              <textarea id="alt-${escapeHtml(d.id)}" name="alternativeNote" maxlength="1000" placeholder="Availability, vehicle and guide, costs, minimum passengers, cancellation terms, or a different arrangement"></textarea>
              <button class="alt" name="action" value="alternative" type="submit">Send confirmation or alternative</button>
            </form>
          </div>`;
        })
        .join("");
      return `<div class="card"><h2>${escapeHtml(group.title)}</h2><p class="muted">${escapeHtml(group.note)}</p>${rows}</div>`;
    })
    .join("");

  return htmlPage(
    "Supplier departure acceptance",
    `<div class="card"><h1>Departure acceptance</h1><p class="muted">Please confirm availability, vehicle and guide, vehicle and guide costs, minimum passenger requirements and cancellation terms for each proposed departure. You can accept, decline, or propose an alternative. A decline does not refund a customer automatically; Wow A Tour will offer an alternative tour or a full refund.</p></div>${sections}`,
  );
}

export async function handleSupplierDeparturesAction(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return htmlPage("Method not allowed", `<div class="card"><h1>Use the acceptance page</h1></div>`, 405);
  if (String(env.PAYMENTS_MODE) === "live") {
    return htmlPage("Unavailable", `<div class="card"><h1>Supplier acceptance is closed in live mode</h1></div>`, 503);
  }
  const form = await readForm(request);
  if (!authorised(request, env, form)) {
    return htmlPage("Link unavailable", `<div class="card"><h1>Link unavailable</h1></div>`, 403);
  }
  const action = form.get("action")?.trim();
  if (action !== "accept" && action !== "decline" && action !== "alternative") {
    return htmlPage("Unknown action", `<div class="card"><h1>Choose accept, decline or alternative</h1></div>`, 400);
  }
  const result = await recordSupplierDepartureAction(env, {
    departureId: form.get("departureId")?.trim() ?? "",
    action,
    alternativeNote: form.get("alternativeNote"),
  });
  if (!result.ok) return htmlPage("Action blocked", `<div class="card"><h1>Action blocked</h1><p class="muted">${escapeHtml(result.message)}</p></div>`, 400);
  const token = tokenFrom(request, form);
  const followUp =
    result.status === "declined"
      ? " A decline does not refund a customer automatically; Wow A Tour will offer an alternative tour or a full refund."
      : result.status === "alternative_proposed"
        ? " Wow A Tour will review the proposal with the customer before confirming or refunding."
        : "";
  return htmlPage(
    "Response recorded",
    `<div class="card"><h1>Response recorded</h1><p class="muted">Status: ${escapeHtml(result.status.replaceAll("_", " "))}. Sale remains closed until the owner opens it.${followUp}</p><p><a class="btn" href="/supplier/departures?t=${encodeURIComponent(token)}">Back to departures</a></p></div>`,
  );
}
