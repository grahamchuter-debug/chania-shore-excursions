#!/usr/bin/env node
/**
 * Per-departure economics for the three Chania tours (4–10 passengers, per channel), break-even,
 * markup vs margin, refund fee losses and price recommendations. Reads the gitignored
 * config/private/chania-tours-economics.json; refuses to run on the public example.
 *
 *   node scripts/chania-economics.mjs --out /tmp/chania-three-tours-build
 *   node scripts/chania-economics.mjs --worker-secret | npx wrangler secret put SUPPLIER_COSTS_JSON ...
 *   node scripts/chania-economics.mjs --leak-values          (used by scripts/cost-leak-check.mjs)
 *
 * Output contains confidential supplier costs and commissions: never write it inside the repository.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PRIVATE = join(ROOT, "config/private/chania-tours-economics.json");
const EXAMPLE = join(ROOT, "config/chania-tours-economics.example.json");
const VEHICLES = ["minivan6", "sprinter10", "sprinter19"];
const CHANNELS = ["direct", "viator", "getyourguide"];

const isPositive = (n) => typeof n === "number" && n > 0;
const isNonNegative = (n) => typeof n === "number" && n >= 0;

export function loadConfig(file = PRIVATE) {
  if (!existsSync(file)) throw new Error(`Missing ${file}. Copy ${EXAMPLE} and add the private values.`);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  for (const v of VEHICLES) if (!isPositive(cfg.vehicles?.[v]?.vehicle)) throw new Error(`vehicles.${v}.vehicle must be positive (private config only).`);
  for (const c of CHANNELS) if (!isNonNegative(cfg.channels?.[c]?.commission)) throw new Error(`channels.${c}.commission must be set (private config only).`);
  for (const [id, t] of Object.entries(cfg.tours ?? {})) {
    if (!isPositive(t.guide?.cost)) throw new Error(`tours.${id}.guide.cost must be positive (private config only).`);
    for (const k of ["admissionAdult", "admissionChild", "admissionInfant", "tastingAdult", "tastingChild", "tastingInfant"]) {
      if (!isNonNegative(t.perGuest?.[k])) throw new Error(`tours.${id}.perGuest.${k} must be set (private config only).`);
    }
  }
  return cfg;
}

const eur = (n) => (n < 0 ? `−€${(-n).toFixed(2)}` : `€${n.toFixed(2)}`);
const pct = (n) => (Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : "—");
const vehicleFor = (seats) => (seats <= 6 ? "minivan6" : seats <= 10 ? "sprinter10" : null);
const headlineStripe = (cfg) => cfg.stripe.scenarios.find((s) => s.name === cfg.stripe.headline) ?? cfg.stripe.scenarios.at(-1);

/** Per-guest amounts WE pay when admissions/tastings are included in the price. */
export function perGuestCost(tour, party, included = true) {
  const g = tour.perGuest;
  const adm = included ? g.admissionAdult * party.adults + g.admissionChild * party.children + g.admissionInfant * party.infants : 0;
  const tasting = g.tastingAdult * party.adults + g.tastingChild * party.children + g.tastingInfant * party.infants;
  return { admission: adm, tasting, total: adm + tasting };
}

/** What the customer pays on site when admission is NOT included. */
export function customerPayable(tour, party) {
  const g = tour.perGuest;
  return g.admissionAdult * party.adults + g.admissionChild * party.children + g.admissionInfant * party.infants;
}

const seatsOf = (p) => p.adults + p.children + p.infants;

export function departureRow(cfg, tour, channelId, party, { admissionIncluded, retail = tour.retail, stripe = headlineStripe(cfg) }) {
  const seats = seatsOf(party);
  const vehicleKey = vehicleFor(seats);
  const gross = retail.adult * party.adults + retail.child * party.children + retail.infant * party.infants;
  const channel = cfg.channels[channelId];
  const bookings = Math.ceil(seats / (cfg.averagePartySize ?? 2));
  const channelFees = channelId === "direct" ? gross * stripe.percent + stripe.fixedPerBooking * bookings : gross * channel.commission;
  const vehicle = cfg.vehicles[vehicleKey].vehicle;
  const guide = seats >= tour.guide.fromSeats ? tour.guide.cost : 0;
  const extras = perGuestCost(tour, party, admissionIncluded);
  const cost = vehicle + guide + extras.total;
  const profit = gross - channelFees - cost;
  return {
    tour: tour.code,
    channel: channelId,
    commissionStatus: channel.status,
    commission: channel.commission,
    seats,
    adults: party.adults,
    children: party.children,
    infants: party.infants,
    vehicle: vehicleKey,
    gross,
    channelFees,
    netRevenue: gross - channelFees,
    vehicleCost: vehicle,
    guideCost: guide,
    admissionCost: extras.admission,
    tastingCost: extras.tasting,
    cost,
    profit,
    markupOnCost: profit / cost,
    grossMargin: profit / gross,
    customerPaysOnSite: admissionIncluded ? 0 : customerPayable(tour, party),
  };
}

const adultsOnly = (n) => ({ adults: n, children: 0, infants: 0 });
const family = (n) => ({ adults: Math.min(2, n), children: Math.max(0, n - 2), infants: 0 });

function breakEven(cfg, tour, channelId, vehicleKey, admissionIncluded, retail) {
  const range = vehicleKey === "minivan6" ? [1, 6] : [7, 10];
  for (let n = range[0]; n <= range[1]; n++) {
    if (departureRow(cfg, tour, channelId, adultsOnly(n), { admissionIncluded, retail }).profit >= 0) return n;
  }
  return null;
}

/** Lowest whole-euro adult price meeting the target (child/infant prices keep their gap to the adult price). */
function priceFor(cfg, tour, admissionIncluded, test) {
  for (let p = 60; p <= 400; p++) {
    const retail = { adult: p, child: p - (tour.retail.adult - tour.retail.child), infant: p - (tour.retail.adult - tour.retail.infant) };
    if (test(retail)) return p;
  }
  return null;
}

export function recommendations(cfg, tourId) {
  const tour = cfg.tours[tourId];
  const t = cfg.recommendationTargets;
  const included = tour.stagingModel !== "customer_payable";
  const models = tourId === "ancient-aptera-chania-old-town" ? [false, true] : [included];
  return models.map((admissionIncluded) => {
    const direct = priceFor(cfg, tour, admissionIncluded, (r) => departureRow(cfg, tour, "direct", adultsOnly(t.minimum), { admissionIncluded, retail: r }).grossMargin >= t.directMarginAtMinimum);
    const ota = Object.fromEntries(
      ["viator", "getyourguide"].map((c) => [
        c,
        priceFor(cfg, tour, admissionIncluded, (r) => departureRow(cfg, tour, c, adultsOnly(t.otaBreakEvenMaxPax), { admissionIncluded, retail: r }).profit >= 0),
      ]),
    );
    return { admissionIncluded, current: tour.retail.adult, direct, ota };
  });
}

function table(rows) {
  const head = "| Pax | Party | Vehicle | Gross | Channel fees | Vehicle | Guide | Admissions | Tastings | Cost | Profit | Markup on cost | Gross margin | Paid on site |";
  const sep = "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|";
  const body = rows.map(
    (r) =>
      `| ${r.seats} | ${r.adults}A ${r.children}C ${r.infants}I | ${r.vehicle} | ${eur(r.gross)} | ${eur(r.channelFees)} | ${eur(r.vehicleCost)} | ${eur(r.guideCost)} | ${eur(r.admissionCost)} | ${eur(r.tastingCost)} | ${eur(r.cost)} | ${eur(r.profit)} | ${pct(r.markupOnCost)} | ${pct(r.grossMargin)} | ${eur(r.customerPaysOnSite)} |`,
  );
  return [head, sep, ...body].join("\n");
}

export function report(cfg) {
  const lines = [];
  const all = [];
  const stripe = headlineStripe(cfg);
  lines.push("# Chania three-tour economics (PRIVATE — supplier rates and commissions)", "");
  lines.push(`Generated ${new Date().toISOString()} from config/private/chania-tours-economics.json. Recommendation only; no prices changed.`, "");
  lines.push(`- Rates: ${cfg.ratesSource}`);
  lines.push(`- Direct channel fees: Stripe ${stripe.name} ${pct(stripe.percent)} + €${stripe.fixedPerBooking.toFixed(2)} per booking, ${cfg.averagePartySize} guests per booking. ${cfg.stripe._source}`);
  for (const c of CHANNELS) lines.push(`- ${c}: commission ${pct(cfg.channels[c].commission)} (${cfg.channels[c].status.toUpperCase()}). ${cfg.channels[c]._source ?? ""}`);
  lines.push("- Markup on cost = profit ÷ supplier cost. Gross margin = profit ÷ gross customer price. They are different numbers; neither includes VAT/TOMS (accountant to confirm).", "");

  for (const [id, tour] of Object.entries(cfg.tours)) {
    const models = [tour.stagingModel !== "customer_payable"];
    lines.push(`## ${tour.code} ${tour.name}`, "");
    lines.push(`Retail (staging, PROPOSED): adult €${tour.retail.adult}, child €${tour.retail.child}, infant €${tour.retail.infant}. Guide: ${tour.guide.kind} €${tour.guide.cost} from ${tour.guide.fromSeats} seat(s).`);
    lines.push(`Per-guest costs: ${tour.perGuest._source}`, "");
    if (tour.retail.infant === tour.retail.adult && tour.perGuest.admissionInfant === 0) {
      lines.push(
        `Every occupied seat pays €${tour.retail.adult}. Children (and infants) cost no admission (€${tour.perGuest.admissionChild}/€${tour.perGuest.admissionInfant}), but infants still take and pay for a seat, so they count towards the 10-seat cap and the vehicle size.`,
        "",
      );
    }
    for (const admissionIncluded of models) {
      const label = admissionIncluded ? "admissions/tastings INCLUDED in the price" : "admission CUSTOMER-PAYABLE on site";
      for (const c of CHANNELS) {
        const rows = [];
        for (let n = 4; n <= 10; n++) rows.push(departureRow(cfg, tour, c, adultsOnly(n), { admissionIncluded }));
        if (id === "falassarna-honey-olive-oil-wine" || id === "ancient-aptera-chania-old-town") {
          for (const n of [4, 6, 10]) rows.push(departureRow(cfg, tour, c, family(n), { admissionIncluded }));
          if (id === "ancient-aptera-chania-old-town") rows.push(departureRow(cfg, tour, c, { adults: 2, children: 1, infants: 1 }, { admissionIncluded }));
        }
        all.push(...rows.map((r) => ({ ...r, model: admissionIncluded ? "included" : "customer_payable" })));
        lines.push(`### ${tour.code} · ${c} (${cfg.channels[c].status}) · ${label}`, "", table(rows), "");
      }
      lines.push(`**Break-even (adults only, ${admissionIncluded ? "included" : "customer-payable"} model):**`, "");
      lines.push("| Channel | Minivan (1–6) | Sprinter (7–10) |", "|---|---|---|");
      for (const c of CHANNELS) {
        const m = breakEven(cfg, tour, c, "minivan6", admissionIncluded, tour.retail);
        const s = breakEven(cfg, tour, c, "sprinter10", admissionIncluded, tour.retail);
        lines.push(`| ${c} | ${m ?? "not within 1–6"} | ${s ?? "not within 7–10"} |`);
      }
      lines.push("");
    }
    if (id === "falassarna-honey-olive-oil-wine") {
      const at10 = departureRow(cfg, tour, "direct", adultsOnly(10), { admissionIncluded: true });
      lines.push(`T3 at 10 passengers with the €${tour.guide.cost} English-speaking guide: direct profit ${eur(at10.profit)}, margin ${pct(at10.grossMargin)}.`, "");
    }
    lines.push("**Recommended prices (recommendation only):**", "");
    for (const r of recommendations(cfg, id)) {
      lines.push(
        `- ${r.admissionIncluded ? "Included model" : "Customer-payable model"}: current €${r.current}; direct needs ≥ €${r.direct} for ${pct(cfg.recommendationTargets.directMarginAtMinimum)} margin at ${cfg.recommendationTargets.minimum} pax; to break even at ${cfg.recommendationTargets.otaBreakEvenMaxPax} pax Viator needs ≥ €${r.ota.viator}, GetYourGuide ≥ €${r.ota.getyourguide} (assumed commissions).`,
      );
    }
    lines.push("");
  }

  lines.push("## Stripe fee sensitivity (direct, 4 adults, included model where applicable)", "", "| Tour | UK | EEA | International |", "|---|---|---|---|");
  for (const [id, tour] of Object.entries(cfg.tours)) {
    const included = tour.stagingModel !== "customer_payable";
    const cells = cfg.stripe.scenarios.map((s) => eur(departureRow(cfg, tour, "direct", adultsOnly(4), { admissionIncluded: included, stripe: s }).profit));
    lines.push(`| ${tour.code} ${id} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("## Refund fee losses (Stripe fees are not returned on refunds)", "");
  for (const [, tour] of Object.entries(cfg.tours)) {
    const perBooking = tour.retail.adult * 2 * stripe.percent + stripe.fixedPerBooking;
    const cancelledAt3 = tour.retail.adult * 3 * stripe.percent + stripe.fixedPerBooking * 2;
    lines.push(`- ${tour.code}: a refunded 2-guest booking loses ${eur(perBooking)}; a departure cancelled below the minimum at 3 paid guests (2 bookings) loses ${eur(cancelledAt3)}.`);
  }
  lines.push("");
  lines.push("## Commission sensitivity at 4 adults (OTA)", "", "| Tour | " + cfg.commissionSensitivity.map(pct).join(" | ") + " |", "|---|" + cfg.commissionSensitivity.map(() => "---").join("|") + "|");
  for (const [, tour] of Object.entries(cfg.tours)) {
    const included = tour.stagingModel !== "customer_payable";
    const cells = cfg.commissionSensitivity.map((c) => {
      const tmp = { ...cfg, channels: { ...cfg.channels, viator: { ...cfg.channels.viator, commission: c } } };
      return eur(departureRow(tmp, tour, "viator", adultsOnly(4), { admissionIncluded: included }).profit);
    });
    lines.push(`| ${tour.code} | ${cells.join(" | ")} |`);
  }
  return { markdown: lines.join("\n") + "\n", rows: all };
}

function csv(rows) {
  const keys = Object.keys(rows[0]);
  const esc = (v) => (typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(4)) : `"${String(v).replace(/"/g, '""')}"`);
  return [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n";
}

/** Worker secret: flat fields (older Workers) + per-product costs + private channel economics, in cents. */
export function workerSecret(cfg) {
  const cents = (n) => Math.round(n * 100);
  const stripe = headlineStripe(cfg);
  const aptera = cfg.tours["ancient-aptera-chania-old-town"];
  const products = {};
  for (const [id, t] of Object.entries(cfg.tours)) {
    const included = t.stagingModel !== "customer_payable";
    const g = t.perGuest;
    products[id] = {
      guideCents: cents(t.guide.cost),
      guideFromSeats: t.guide.fromSeats,
      perAdultCents: cents((included ? g.admissionAdult : 0) + g.tastingAdult),
      perChildCents: cents((included ? g.admissionChild : 0) + g.tastingChild),
      perInfantCents: cents((included ? g.admissionInfant : 0) + g.tastingInfant),
    };
  }
  const channels = {};
  for (const c of CHANNELS) {
    const ch = cfg.channels[c];
    const retailCents = {};
    const netCents = {};
    for (const [id, t] of Object.entries(cfg.tours)) {
      retailCents[id] = cents(t.retail.adult);
      netCents[id] = cents(t.retail.adult * (1 - ch.commission));
    }
    channels[c] = { status: ch.status, commissionPercent: ch.commission * 100, retailCents, netCents };
  }
  return {
    currency: cfg.currency,
    vehicleCents: Object.fromEntries(VEHICLES.map((v) => [v, cents(cfg.vehicles[v].vehicle)])),
    guideCents: cents(aptera.guide.cost),
    admissionCentsPerSeat: 0,
    tastingCentsPerSeat: 0,
    stripeFeePercent: stripe.percent * 100,
    stripeFeeFixedCents: cents(stripe.fixedPerBooking),
    products,
    channels,
  };
}

/** Private cost values the public output must never contain (see scripts/cost-leak-check.mjs). */
export function leakValues(cfg) {
  const distinctive = new Set(cfg.leakCheck?.extraDistinctive ?? []);
  const small = new Set(cfg.leakCheck?.extraSmall ?? []);
  for (const v of VEHICLES) distinctive.add(cfg.vehicles[v].vehicle);
  for (const t of Object.values(cfg.tours)) {
    distinctive.add(t.guide.cost);
    for (const v of VEHICLES) if (cfg.vehicles[v].seats >= t.guide.fromSeats) distinctive.add(cfg.vehicles[v].vehicle + t.guide.cost);
  }
  for (const t of Object.values(cfg.tours)) {
    for (const [k, n] of Object.entries(t.perGuest)) if (!k.startsWith("_") && n > 0) (n >= 100 ? distinctive : small).add(n);
  }
  const percents = [...new Set(CHANNELS.map((c) => cfg.channels[c].commission).filter((c) => c > 0).map((c) => Math.round(c * 1000) / 10))];
  return { distinctive: [...distinctive].sort((a, b) => a - b), small: [...small].sort((a, b) => a - b), percents };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const cfg = loadConfig();
  if (args.includes("--worker-secret")) {
    process.stdout.write(JSON.stringify(workerSecret(cfg)));
  } else if (args.includes("--leak-values")) {
    process.stdout.write(JSON.stringify(leakValues(cfg)));
  } else {
    const outIdx = args.indexOf("--out");
    const outDir = resolve(outIdx >= 0 ? args[outIdx + 1] : "/tmp/chania-three-tours-build");
    if (outDir.startsWith(ROOT)) throw new Error("Refusing to write confidential economics inside the repository.");
    mkdirSync(outDir, { recursive: true });
    const { markdown, rows } = report(cfg);
    writeFileSync(join(outDir, "economics.md"), markdown);
    writeFileSync(join(outDir, "economics-per-departure.csv"), csv(rows));
    console.log(`Wrote ${join(outDir, "economics.md")} and economics-per-departure.csv (${rows.length} rows).`);
  }
}
