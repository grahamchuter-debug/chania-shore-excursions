#!/usr/bin/env node
/**
 * Aptera & Old Town per-departure economics by vehicle size. Reads supplier rates from the
 * gitignored config/private/aptera-economics.json; refuses to run on the public example.
 *
 *   node scripts/aptera-economics.mjs --out /tmp/chania-aptera-booking/economics.md
 *   node scripts/aptera-economics.mjs --worker-secret | npx wrangler secret put SUPPLIER_COSTS_JSON ...
 *
 * Output contains confidential supplier costs: never write it inside the repository.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRIVATE = join(ROOT, "config/private/aptera-economics.json");
const EXAMPLE = join(ROOT, "config/aptera-economics.example.json");

export const VEHICLES = ["minivan6", "sprinter10", "sprinter19"];

export function loadConfig(file = PRIVATE) {
  if (!existsSync(file)) throw new Error(`Missing ${file}. Copy ${EXAMPLE} and add the supplier rates.`);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  for (const v of VEHICLES) {
    const rate = cfg.vehicles?.[v];
    if (!rate || typeof rate.vehicle !== "number" || rate.vehicle <= 0 || typeof rate.seats !== "number") {
      throw new Error(`vehicles.${v} needs a positive vehicle rate and seat count (private config only).`);
    }
  }
  if (typeof cfg.guidePerDeparture !== "number" || cfg.guidePerDeparture <= 0) {
    throw new Error("guidePerDeparture must be a positive number (private config only).");
  }
  if (typeof cfg.seatPrice !== "number" || cfg.seatPrice <= 0) throw new Error("seatPrice must be a positive number.");
  return cfg;
}

const eur = (n) => (n < 0 ? `−€${(-n).toFixed(2)}` : `€${n.toFixed(2)}`);
const pct = (n) => (Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : "—");

/** Supplier cost of one departure on `vehicle` with `pax` seats (vehicle + guide + per-seat extras). */
export function departureCost(cfg, vehicle, pax) {
  const perSeat = (cfg.admission?.includedInPrice ? cfg.admission.perSeat : 0) + (cfg.tastingPerSeat ?? 0);
  return cfg.vehicles[vehicle].vehicle + cfg.guidePerDeparture + perSeat * pax;
}

/** Revenue kept after the channel's fees: card fees per booking (direct) or commission (OTA). */
export function channelFees(cfg, channel, pax) {
  const gross = cfg.seatPrice * pax;
  const bookings = Math.ceil(pax / (cfg.averagePartySize ?? 2));
  return channel.kind === "ota" ? gross * channel.percent : gross * channel.percent + channel.fixedPerBooking * bookings;
}

export function row(cfg, channel, vehicle, pax) {
  const revenue = cfg.seatPrice * pax;
  const fees = channelFees(cfg, channel, pax);
  const cost = departureCost(cfg, vehicle, pax);
  const profit = revenue - fees - cost;
  return { pax, revenue, fees, cost, profit, markup: profit / cost, margin: profit / revenue };
}

export function breakEvenPax(cfg, channel, vehicle) {
  for (let pax = 1; pax <= cfg.vehicles[vehicle].seats; pax += 1) {
    if (row(cfg, channel, vehicle, pax).profit >= 0) return pax;
  }
  return null;
}

export function channels(cfg) {
  return [
    ...cfg.stripe.scenarios.map((s) => ({ name: `Direct — ${s.name}`, kind: "direct", percent: s.percent, fixedPerBooking: s.fixedPerBooking })),
    ...cfg.otaCommissions.rates.map((r) => ({ name: `OTA ${Math.round(r * 100)}% commission`, kind: "ota", percent: r, fixedPerBooking: 0 })),
  ];
}

function table(cfg, channel, vehicle, paxList) {
  const seats = cfg.vehicles[vehicle].seats;
  const out = [
    `| Pax | Revenue | ${channel.kind === "ota" ? "OTA commission" : "Stripe fees"} | Supplier cost | Gross profit | Markup on cost | Gross margin |`,
    "|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const pax of paxList) {
    if (pax > seats) {
      out.push(`| ${pax} | — | — | — | exceeds ${seats} seats | — | — |`);
      continue;
    }
    const r = row(cfg, channel, vehicle, pax);
    out.push(`| ${pax} | ${eur(r.revenue)} | ${eur(r.fees)} | ${eur(r.cost)} | ${eur(r.profit)} | ${pct(r.markup)} | ${pct(r.margin)} |`);
  }
  return out;
}

export function report(cfg) {
  const chans = channels(cfg);
  const paxRange = Array.from({ length: 10 }, (_, i) => i + 1);
  const out = [];
  out.push("# Aptera & Old Town — per-departure economics by vehicle (CONFIDENTIAL, do not commit)", "");
  out.push(`Seat price **${eur(cfg.seatPrice)}** for every occupied seat (adults, children, infants). PROPOSED, not approved.`);
  out.push(
    `Supplier rates (${cfg.ratesSource ?? "source not recorded"}): ` +
      VEHICLES.map((v) => `${cfg.vehicles[v].label ?? v} ${eur(cfg.vehicles[v].vehicle)} + guide ${eur(cfg.guidePerDeparture)} = **${eur(departureCost(cfg, v, 0))}**`).join("; ") +
      ".",
  );
  out.push(
    `Admission ${cfg.admission?.includedInPrice ? `INCLUDED at ${eur(cfg.admission.perSeat)}/seat` : `excluded (guests pay ${eur(cfg.admission?.perSeat ?? 0)} full / ${eur(cfg.admission?.reducedPerSeat ?? 0)} reduced on site)`}; tasting ${eur(cfg.tastingPerSeat ?? 0)}/seat. Card fees per booking assume ${cfg.averagePartySize ?? 2} seats per booking.`,
  );
  out.push(`Stripe fees: ${cfg.stripe._source ?? ""}`, "");

  out.push("## Break-even passengers (gross profit ≥ 0)", "");
  out.push(`| Vehicle | ${chans.map((c) => c.name).join(" | ")} |`);
  out.push(`|---|${chans.map(() => "---:").join("|")}|`);
  for (const v of VEHICLES) {
    out.push(`| ${cfg.vehicles[v].label ?? v} | ${chans.map((c) => breakEvenPax(cfg, c, v) ?? "never").join(" | ")} |`);
  }
  out.push("");

  for (const v of VEHICLES) {
    const list = v === "sprinter19" ? [...paxRange, 19] : paxRange;
    out.push(`## ${cfg.vehicles[v].label ?? v} — ${eur(departureCost(cfg, v, 0))} per departure${v === "sprinter19" ? " (INTERNAL ONLY: manual path, never sold online)" : ""}`, "");
    for (const c of chans) {
      out.push(`### ${c.name}`, "", ...table(cfg, c, v, list), "");
    }
  }

  out.push("## One Sprinter vs two minivans (7–12 passengers, direct EEA card)", "");
  const direct = chans.find((c) => c.kind === "direct" && /EEA/i.test(c.name)) ?? chans[0];
  const twoVansTwoGuides = 2 * (cfg.vehicles.minivan6.vehicle + cfg.guidePerDeparture);
  const twoVansOneGuide = 2 * cfg.vehicles.minivan6.vehicle + cfg.guidePerDeparture;
  out.push("| Pax | Revenue | Net of fees | 10-seat Sprinter | GP | 2 minivans + 2 guides | GP | 2 minivans + 1 guide (unlikely) | GP | 19-seat (manual) | GP |");
  out.push("|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (let pax = 7; pax <= 12; pax += 1) {
    const revenue = cfg.seatPrice * pax;
    const net = revenue - channelFees(cfg, direct, pax);
    const sprinter = pax <= cfg.vehicles.sprinter10.seats ? departureCost(cfg, "sprinter10", pax) : null;
    const big = departureCost(cfg, "sprinter19", pax);
    const extras = departureCost(cfg, "minivan6", pax) - departureCost(cfg, "minivan6", 0);
    out.push(
      `| ${pax} | ${eur(revenue)} | ${eur(net)} | ${sprinter == null ? "too small" : eur(sprinter)} | ${sprinter == null ? "—" : eur(net - sprinter)} | ${eur(twoVansTwoGuides + extras)} | ${eur(net - twoVansTwoGuides - extras)} | ${eur(twoVansOneGuide + extras)} | ${eur(net - twoVansOneGuide - extras)} | ${eur(big)} | ${eur(net - big)} |`,
    );
  }
  out.push("");

  const refundLoss = (pax) => channelFees(cfg, direct, pax);
  out.push("## Refund cost", "");
  out.push(
    `Stripe does not return its fee on refunds (verified in test mode). Cancelling a below-minimum departure with 3 paid seats in one booking (EEA card) loses ${eur(cfg.seatPrice * 3 * direct.percent + direct.fixedPerBooking)}; at the assumed party size the loss is ${eur(refundLoss(3))}.`,
    "",
  );
  if (cfg.vatNote) out.push("## VAT / TOMS", "", cfg.vatNote, "");
  return out.join("\n");
}

/** Worker secret payload (cents) for SUPPLIER_COSTS_JSON. */
export function workerSecret(cfg) {
  const scenario = cfg.stripe.scenarios.find((s) => /EEA/i.test(s.name)) ?? cfg.stripe.scenarios[0];
  return JSON.stringify({
    currency: cfg.currency ?? "EUR",
    vehicleCents: Object.fromEntries(VEHICLES.map((v) => [v, Math.round(cfg.vehicles[v].vehicle * 100)])),
    guideCents: Math.round(cfg.guidePerDeparture * 100),
    admissionCentsPerSeat: cfg.admission?.includedInPrice ? Math.round(cfg.admission.perSeat * 100) : 0,
    tastingCentsPerSeat: Math.round((cfg.tastingPerSeat ?? 0) * 100),
    stripeFeePercent: scenario.percent * 100,
    stripeFeeFixedCents: Math.round(scenario.fixedPerBooking * 100),
  });
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig();
  if (process.argv.includes("--worker-secret")) {
    process.stdout.write(workerSecret(cfg));
  } else {
    const text = report(cfg);
    const i = process.argv.indexOf("--out");
    if (i > -1) {
      const target = resolve(process.argv[i + 1]);
      if (target.startsWith(resolve(ROOT) + "/")) throw new Error("Refusing to write confidential economics inside the repository.");
      writeFileSync(target, text + "\n");
      console.log(`Wrote ${target}`);
    } else {
      console.log(text);
    }
  }
}
