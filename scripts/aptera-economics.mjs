#!/usr/bin/env node
/**
 * Aptera & Old Town per-departure economics. Reads the supplier net from the gitignored
 * config/private/aptera-economics.json; refuses to run on the public example.
 *
 *   node scripts/aptera-economics.mjs [--out /tmp/chania-aptera-booking/economics.md]
 *
 * Write output outside the repository: it contains confidential supplier costs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRIVATE = join(ROOT, "config/private/aptera-economics.json");
const EXAMPLE = join(ROOT, "config/aptera-economics.example.json");

export function loadConfig(file = PRIVATE) {
  if (!existsSync(file)) throw new Error(`Missing ${file}. Copy ${EXAMPLE} and add the supplier net.`);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  if (typeof cfg.supplierNetPerDeparture !== "number" || cfg.supplierNetPerDeparture <= 0) {
    throw new Error("supplierNetPerDeparture must be a positive number (private config only).");
  }
  return cfg;
}

const eur = (n) => `€${n.toFixed(2)}`;
const pct = (n) => `${(n * 100).toFixed(1)}%`;

/** Net received from `pax` paying adults at `price`, after card fees or OTA commission. */
export function netRevenue({ price, pax, percent, fixedPerBooking = 0, partySize = 2 }) {
  const gross = price * pax;
  const bookings = Math.ceil(pax / partySize);
  const fees = gross * percent + fixedPerBooking * bookings;
  return { gross, fees, net: gross - fees, bookings };
}

export function breakEvenPrice({ cost, pax, percent, fixedPerBooking = 0, partySize = 2 }) {
  return (cost + fixedPerBooking * Math.ceil(pax / partySize)) / (pax * (1 - percent));
}

export function markupToMargin(markup) {
  return markup / (1 + markup);
}

export function report(cfg) {
  const cost = cfg.supplierNetPerDeparture;
  const party = cfg.averagePartySize ?? 2;
  const channels = [
    ...cfg.stripe.scenarios.map((s) => ({ name: `Direct — ${s.name}`, percent: s.percent, fixedPerBooking: s.fixedPerBooking })),
    ...cfg.otaCommissions.rates.map((r) => ({ name: `OTA ${Math.round(r * 100)}% commission`, percent: r, fixedPerBooking: 0 })),
  ];
  const out = [];
  out.push("# Aptera & Old Town — per-departure economics (CONFIDENTIAL, do not commit)", "");
  out.push(`Supplier net per departure (one minivan + guide, max ${cfg.seatsPerVehicle} seats): **${eur(cost)}**, admission excluded.`);
  out.push(`Assumed average party size for per-booking card fees: ${party}. All guests modelled as adults unless stated.`, "");

  out.push("## Break-even adult price per person", "");
  out.push(`| Channel | ${cfg.paxScenarios.map((n) => `${n} pax`).join(" | ")} |`);
  out.push(`|---|${cfg.paxScenarios.map(() => "---:").join("|")}|`);
  for (const c of channels) {
    out.push(`| ${c.name} | ${cfg.paxScenarios.map((pax) => eur(breakEvenPrice({ cost, pax, ...c, partySize: party }))).join(" | ")} |`);
  }
  out.push("");

  const m = cfg.targetMarkupOnCost;
  out.push(`## Price needed for a ${pct(m)} markup on cost (= ${pct(markupToMargin(m))} margin on net revenue)`, "");
  out.push(`| Channel | ${cfg.paxScenarios.map((n) => `${n} pax`).join(" | ")} |`);
  out.push(`|---|${cfg.paxScenarios.map(() => "---:").join("|")}|`);
  for (const c of channels) {
    out.push(`| ${c.name} | ${cfg.paxScenarios.map((pax) => eur(breakEvenPrice({ cost: cost * (1 + m), pax, ...c, partySize: party }))).join(" | ")} |`);
  }
  out.push("");

  for (const price of cfg.candidateAdultPrices) {
    out.push(`## Adult price ${eur(price)} — profit per departure`, "");
    out.push(`Break-even pax (direct, international card): ${(cost / (price * (1 - cfg.stripe.scenarios[1].percent) - cfg.stripe.scenarios[1].fixedPerBooking / party)).toFixed(2)}`, "");
    out.push("| Channel | Pax | Gross | Fees/commission | Net | Profit | Margin on net | Markup on cost |");
    out.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const c of channels) {
      for (const pax of cfg.paxScenarios) {
        const r = netRevenue({ price, pax, ...c, partySize: party });
        const profit = r.net - cost;
        out.push(`| ${c.name} | ${pax} | ${eur(r.gross)} | ${eur(r.fees)} | ${eur(r.net)} | ${eur(profit)} | ${pct(profit / r.net)} | ${pct(profit / cost)} |`);
      }
    }
    out.push("");
  }

  const fullShare = cost / cfg.seatsPerVehicle;
  out.push("## Child and infant pricing check", "");
  out.push(`Every guest, including infants, uses a seat. Cost per seat: ${eur(fullShare)} with a full van, ${eur(cost / 4)} at 4 seats, ${eur(cost / 3)} at 3 seats.`);
  out.push(`Proposed child ${eur(cfg.proposedChildPrice)} covers a seat share at 4+ seats. Proposed infant ${eur(cfg.proposedInfantPrice)} is **below** the seat cost even with a full van, so each infant reduces departure profit versus selling that seat to an adult.`, "");
  out.push(`Admission (${eur(cfg.admission.adultFull)} adult full price, official 2026 listing) is ${cfg.admission.includedInPrice ? "INCLUDED — add it to cost" : "excluded — paid by guests on site"}.`, "");
  return out.join("\n");
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const text = report(loadConfig());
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
