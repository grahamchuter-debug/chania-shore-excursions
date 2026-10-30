/**
 * Distribution channel rules and exposure gates (alert/admin only: nothing is published to any channel).
 *
 * Rules are per channel, each with the official source, section, version and check date, and a status:
 *   verified   = read in the channel's current official supplier terms or help centre;
 *   unverified = not confirmed from an official source for our account (blocks exposure).
 * A channel can only be exposed when every exposure-critical rule is verified AND the departure passes
 * the direct sale gates. GetYourGuide additionally needs the minimum secured (paid seats >= minimum)
 * or owner-approved cancellation terms, because its terms charge a fee for any non-force-majeure
 * supplier cancellation, including too few participants.
 *
 * Channel prices, nets and commissions are private: they live in the SUPPLIER_COSTS_JSON secret and
 * the gitignored economics config, never here.
 */
import type { DepartureCommercials, SaleBlock } from "../../../shared/world-booking/departures";

export type ChannelId = "direct" | "viator" | "getyourguide";
export type RuleStatus = "verified" | "unverified";

export type ChannelSource = { title: string; url: string; section: string; version: string; checkedOn: string };

export type ChannelRuleItem = { status: RuleStatus; summary: string; source?: string };

export type ChannelRules = {
  id: ChannelId;
  label: string;
  sources: readonly ChannelSource[];
  rules: {
    lowParticipantCancellation: ChannelRuleItem;
    supplierCancellationPenalty: ChannelRuleItem;
    salesCutoff: ChannelRuleItem;
    minimumParticipants: ChannelRuleItem;
    pricingControl: ChannelRuleItem;
    mandatoryFees: ChannelRuleItem;
    commission: ChannelRuleItem;
  };
  /** Deadlines before the start that justify an earlier ops warning. Only verified ones are used. */
  deadlines: ReadonlyArray<{ hoursBeforeStart: number; label: string; status: RuleStatus }>;
};

const CHECKED = "2026-10-30";

const GYG_TERMS: ChannelSource = {
  title: "GetYourGuide Supplier Terms and Conditions",
  url: "https://www.getyourguide.com/c/supplier-terms-and-conditions/",
  section: "§3.4, §3.10, §4.1, Definitions (Cancellation Fee, Force Majeure Situation, Service Failure)",
  version: "Version 1 Oct 2026",
  checkedOn: CHECKED,
};
const GYG_GUIDELINES: ChannelSource = {
  title: "GetYourGuide Activity Quality Guidelines (Supply Partner Help Center)",
  url: "https://supply.getyourguide.support/hc/en-us/articles/29184465026845-GetYourGuide-Activity-Quality-Guidelines",
  section: "Booking Policies and Requirements; Pricing and Fees",
  version: "Updated 29 Jul 2025",
  checkedOn: CHECKED,
};
const GYG_ALTERNATIVES: ChannelSource = {
  title: "Alternatives to cancelling/reducing cancellations (Supply Partner Help Center)",
  url: "https://supply.getyourguide.support/hc/en-us/articles/13981012210461-Alternatives-to-cancelling-reducing-cancellations",
  section: "Set a minimum number of participants",
  version: "Updated 30 Jul 2024",
  checkedOn: CHECKED,
};
const VIATOR_AGREEMENT: ChannelSource = {
  title: "Updated Supplier Agreement (August 2026) — Viator Operator Resource Center",
  url: "https://operatorresources.viator.com/updated-supplier-agreement-august-2026/",
  section: "2 Retail pricing; 3 Mandatory in-destination fees; 5 API connectivity (summary of the agreement, not the agreement text)",
  version: "Published 9 Jul 2026, effective 1 Aug 2026",
  checkedOn: CHECKED,
};
const VIATOR_CANCELLATIONS: ChannelSource = {
  title: "Managing Cancellations: Best Practices — Viator Operator Resource Center",
  url: "https://operatorresources.viator.com/managing-cancellations-best-practices-for-your-business-and-your-customers/",
  section: "When there is no option but to cancel; Keeping track of your cancellation rate",
  version: "Published 25 Jan 2021",
  checkedOn: CHECKED,
};
const VIATOR_API: ChannelSource = {
  title: "Viator Reservation System API",
  url: "https://docs.viator.com/supplier-api/technical/",
  section: "Booking Cut-off (bookingCutoff)",
  version: "Online documentation",
  checkedOn: CHECKED,
};

export const CHANNEL_RULES: Readonly<Record<ChannelId, ChannelRules>> = {
  direct: {
    id: "direct",
    label: "Direct (this site)",
    sources: [],
    rules: {
      lowParticipantCancellation: { status: "verified", summary: "Our own terms: below the minimum at the decision point, ops runs it or declines with a full refund." },
      supplierCancellationPenalty: { status: "verified", summary: "None (own channel); Stripe fees are not returned on refunds." },
      salesCutoff: { status: "verified", summary: "Our own cutoffs (48h before arrival; 12h once operating)." },
      minimumParticipants: { status: "verified", summary: "Our own minimum per tour." },
      pricingControl: { status: "verified", summary: "We set the retail price." },
      mandatoryFees: { status: "verified", summary: "Shown before payment; site admission acknowledged where paid on site." },
      commission: { status: "verified", summary: "No commission; card fees only." },
    },
    deadlines: [],
  },
  getyourguide: {
    id: "getyourguide",
    label: "GetYourGuide",
    sources: [GYG_TERMS, GYG_GUIDELINES, GYG_ALTERNATIVES],
    rules: {
      lowParticipantCancellation: {
        status: "verified",
        summary:
          "Only Force Majeure cancellations are justifiable (§3.10(ii)); too few participants is not Force Majeure, so it is an unjustifiable cancellation. Help Center: confirmed bookings should not be cancelled for low numbers.",
        source: "GYG T&C §3.10; Alternatives to cancelling",
      },
      supplierCancellationPenalty: {
        status: "verified",
        summary: "Cancellation Fee = 25% of the Retail Price per affected Customer for an unjustifiable cancellation (§3.10(i), Definitions); may be waived if an equivalent alternative is given the same day; repeated failures can end the agreement.",
        source: "GYG T&C §3.10(i), Definitions",
      },
      salesCutoff: { status: "verified", summary: "Cut-off for new bookings cannot exceed 10 hours before start (quality guideline). Conflicts with our 48h supplier cutoff.", source: "GYG Activity Quality Guidelines" },
      minimumParticipants: { status: "verified", summary: "Minimum participants to confirm should be 5 or less.", source: "GYG Activity Quality Guidelines" },
      pricingControl: { status: "verified", summary: "Supplier sets the Retail Price (§3.4).", source: "GYG T&C §3.4" },
      mandatoryFees: { status: "verified", summary: "Retail Price must include all Required Fees (admissions, required tastings); none may be collected on site (§3.4).", source: "GYG T&C §3.4" },
      commission: { status: "unverified", summary: "Commission % is account-specific (§4.1, 'as specified in the Supplier Account'); our rate is not known." },
    },
    deadlines: [],
  },
  viator: {
    id: "viator",
    label: "Viator",
    sources: [VIATOR_AGREEMENT, VIATOR_CANCELLATIONS, VIATOR_API],
    rules: {
      lowParticipantCancellation: {
        status: "unverified",
        summary:
          "Public guidance only: consolidate or offer alternatives first, give at least 24h notice; supplier cancellations count towards the cancellation rate (<5% Good, <2% Excellent, rolling 90 days). The agreement text itself was not available to verify.",
        source: "Viator Managing Cancellations",
      },
      supplierCancellationPenalty: { status: "unverified", summary: "No public fee schedule found; the Aug 2026 summary mentions charge-backs only for undisclosed mandatory fees." },
      salesCutoff: { status: "verified", summary: "Supplier-set booking cut-off (bookingCutoff for API products).", source: "Viator Reservation System API" },
      minimumParticipants: { status: "unverified", summary: "Not found in official public sources." },
      pricingControl: {
        status: "verified",
        summary: "Since 1 Aug 2026 Viator and partners control the final Retail Price; the supplier's payout is anchored to the Net Rate it sets.",
        source: "Viator Updated Supplier Agreement (Aug 2026) §2",
      },
      mandatoryFees: { status: "verified", summary: "Mandatory on-site third-party fees must be disclosed in structured fields or may be charged back.", source: "Viator Updated Supplier Agreement (Aug 2026) §3" },
      commission: { status: "unverified", summary: "Commission / net-rate terms are account-specific; not known." },
    },
    deadlines: [],
  },
};

/** Exposure-critical rules: an unverified one blocks the channel. */
const CRITICAL: ReadonlyArray<keyof ChannelRules["rules"]> = [
  "lowParticipantCancellation",
  "supplierCancellationPenalty",
  "salesCutoff",
  "minimumParticipants",
  "pricingControl",
  "mandatoryFees",
  "commission",
];

/**
 * Owner decision 2026-10-30: direct Wow A Tour bookings only. Viator and GetYourGuide are disabled
 * outright; approvals and verified rules cannot expose a disabled channel. Re-enabling needs a new,
 * recorded owner decision and a code change.
 */
export const CHANNEL_ENABLED: Readonly<Record<ChannelId, boolean>> = { direct: true, viator: false, getyourguide: false };

/** Owner approvals (none given). Changing these needs an explicit, recorded owner decision. */
export type ChannelApprovals = {
  getyourguide: { cancellationTermsApproved: boolean; approvedBy: string | null; approvedAt: string | null };
  viator: { termsApproved: boolean; approvedBy: string | null; approvedAt: string | null };
};

export const CHANNEL_APPROVALS: ChannelApprovals = {
  getyourguide: { cancellationTermsApproved: false, approvedBy: null, approvedAt: null },
  viator: { termsApproved: false, approvedBy: null, approvedAt: null },
};

export type ExposureInput = { saleBlock: SaleBlock | null; paidSeats: number; minimum: number };
export type Exposure = { channel: ChannelId; exposed: boolean; reasons: string[] };

export function unverifiedRules(rules: ChannelRules): string[] {
  return CRITICAL.filter((k) => rules.rules[k].status !== "verified");
}

export function channelExposure(
  channel: ChannelId,
  input: ExposureInput,
  options: { rules?: Readonly<Record<ChannelId, ChannelRules>>; approvals?: ChannelApprovals } = {},
): Exposure {
  const rules = (options.rules ?? CHANNEL_RULES)[channel];
  const approvals = options.approvals ?? CHANNEL_APPROVALS;
  const reasons: string[] = [];
  if (!CHANNEL_ENABLED[channel]) reasons.push("channel disabled by the owner (direct bookings only, decided 2026-10-30)");
  if (input.saleBlock) reasons.push(`not sellable (${input.saleBlock.code})`);
  const unverified = unverifiedRules(rules);
  if (unverified.length) reasons.push(`rules unverified: ${unverified.join(", ")}`);
  if (channel === "getyourguide" && input.paidSeats < input.minimum && !approvals.getyourguide.cancellationTermsApproved) {
    reasons.push(`minimum not secured (${input.paidSeats}/${input.minimum} paid) and GYG cancellation terms not approved`);
  }
  if (channel === "viator" && !approvals.viator.termsApproved) reasons.push("Viator terms not approved by the owner");
  return { channel, exposed: reasons.length === 0, reasons };
}

export function allExposures(input: ExposureInput, options?: Parameters<typeof channelExposure>[2]): Exposure[] {
  return (["direct", "viator", "getyourguide"] as const).map((c) => channelExposure(c, input, options));
}

export type WarningPoint = { hours: number; reason: string };

/**
 * Early-warning points for a tour: the 7-day profitability check, 24h before the supplier confirmation
 * cutoff (owner-supplied written supplier terms), and 24h before any VERIFIED channel deadline.
 * Unverified channel deadlines never create warnings.
 */
export function warningHoursFor(
  commercials: DepartureCommercials,
  rules: Readonly<Record<ChannelId, ChannelRules>> = CHANNEL_RULES,
): WarningPoint[] {
  const points = new Map<number, string>();
  points.set(168, "7-day profitability check");
  for (const h of commercials.earlyWarningHours) if (!points.has(h)) points.set(h, "early warning");
  points.set(commercials.supplierConfirmationCutoffHours + 24, "24h before the supplier confirmation cutoff");
  for (const channel of Object.values(rules)) {
    for (const d of channel.deadlines) {
      if (d.status === "verified") points.set(d.hoursBeforeStart + 24, `24h before ${channel.label}: ${d.label}`);
    }
  }
  return [...points.entries()].map(([hours, reason]) => ({ hours, reason })).sort((a, b) => b.hours - a.hours);
}
