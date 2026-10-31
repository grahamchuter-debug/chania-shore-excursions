# Ancient Aptera & Chania Old Town: questions for the accountant and the Greek adviser

Prepared 2026-10-31 for Wow A Tour. This pack asks questions; it does not answer them. Nothing in it is legal,
tax or regulatory advice. The background and official sources for each item are in
`docs/data-retention-policy.md` §8 and §9. Private commercial figures (supplier rates, costs, margins) are not in
this repository; the owner shares them with the adviser directly.

## Facts to give the adviser

- **Product.** "Ancient Aptera & Chania Old Town", a shared, dated half-day excursion from Chania (Crete) for
  cruise passengers. There are 16 departures between May and October 2027.
- **Price and capacity.** €169 per seat, admission included. Each departure needs at least 4 and takes at most
  10 passengers in one vehicle.
- **Selling.** Sold online at chaniashoreexcursions.com in Wow A Tour's own name. Payment is taken by Stripe at
  booking under the UK Stripe account "Wow A Tour Limited".
- **Supply.** The transport and a licensed guide are bought from a Greek tourism supplier. Admission tickets are
  bought in and included in the price.
- **Cancellation.**
  - Wow A Tour decides 72 hours before departure whether the trip runs.
  - If it cancels (for example because the minimum is not met), the customer gets a full refund.
  - Customer cancellation follows the published terms. The checkout states that the statutory 14-day
    withdrawal right does not apply to a dated leisure service.
- **Records.** Booking and payment records are kept in a Cloudflare database (UK company, EU customers). The
  current retention plan is 6 years for the accounting record and 6 months for contact details after the tour.

## Questions for the UK accountant

| # | Question | What we need back | What it changes |
| --- | --- | --- | --- |
| A1 | Which legal entity is the seller, the Stripe merchant and the data controller? Is it the same company as "Wow A Tour Limited" on Stripe? What company details must the site show (name, number, registered address)? | Entity name, company number, registered address | Terms, privacy notice, checkout and receipt wording |
| A2 | Is this sale within the Tour Operators' Margin Scheme (Notice 709/5)? Is the margin on travel enjoyed in Greece zero-rated in the UK? Does including the admission tickets change anything? | The scheme, plus how the margin is calculated per departure or per period | Price display, invoices, which cost records to keep outside D1 |
| A3 | Which accounting records must be kept, and for how long: 6 years (UK) or longer if Greek rules apply (see G2)? May the customer name be dropped earlier under the retail exception? | A retention period for each record type | `docs/data-retention-policy.md` §2 |
| A4 | What is the treatment of refunds when Wow A Tour cancels at 72 hours, and of any cost the supplier still charges for that date? | The accounting treatment | Refund and supplier-payment process |
| A5 | Does EU GDPR (Art. 3(2)) require an EU representative (Art. 27) for this volume of EU customer bookings? | Yes or no, with a named representative if yes | Privacy notice |

## Questions for the Greek tourism and tax adviser

| # | Question | What we need back | What it changes |
| --- | --- | --- | --- |
| G1 | May a company established outside the EU sell this excursion in its own name? Or must the excursion be organised and sold through a travel agency duly operating in Greece (Law 4276/2014 art. 1; JMD 18914/2021)? Does buying the whole service from the licensed supplier satisfy this? What must the contract with the supplier say? | A written position and any contract clauses | Whether the current selling model can go live |
| G2 | Does Greece expect a Greek VAT registration for these sales under the normal place-of-supply rules (passenger transport where performed; on-site cultural services and admissions where carried out)? The EU margin scheme does not cover a non-EU operator. If registration is needed, from when, and what are the myDATA and invoicing duties per sale? | A written position; a registration plan if yes | Pricing, invoices, record retention (possibly 10 years) |
| G3 | Which licence numbers must be displayed on the site and the confirmation: the supplier's M.H.T.E. number, or any of Wow A Tour's own? | The numbers and where to show them | Site footer, terms, confirmation email |
| G4 | What evidence should Wow A Tour hold that the guide for each date is on the Ministry of Tourism Tour Guide Register (Law 5121/2024)? | The document to request from the supplier | Supplier document checklist |
| G5 | What insurance is required: public liability for Wow A Tour and the supplier, and any Greek travel-agency guarantee? Who must hold it? | Policy requirements | Insurance purchase; supplier document checklist |
| G6 | Is a single dated excursion sold on its own outside the Package Travel Directive? Would it fall inside if sold alongside a cruise or hotel? | A written position | Product design; insolvency protection if needed |
| G7 | Is the customer-facing statement "no 14-day withdrawal right for a dated leisure service" correct for EU consumers? Is the published cancellation policy enforceable as written? | Confirmed or corrected wording | Checkout and terms text |

## Supplier documents to request (for the owner, not the adviser)

- Written confirmation of the 2027 dates, vehicle capacity and rates.
- Written cancellation terms: what Wow A Tour owes if it cancels at 72 hours, and the release deadline for unsold
  seats.
- The supplier's M.H.T.E. (tourism licence) number and insurance certificate.
- The guide's Tour Guide Register entry.

The owner's commercial approval records the supplier basis statement ("Owner confirms supplier availability,
guide arrangements and commercial terms from correspondence retained externally. Supporting supplier
insurance/licensing documents have not been independently inspected unless separately recorded."). That is
the commercial basis for releasing a date. **It is not legal clearance.** When the documents above arrive, the
owner may record each one at `/admin/approvals` as an inspected attachment (file name, SHA-256, size; marked
inspected only by the owner, after reading it).

The answers to this pack are recorded as separate launch gate sign-offs at `/admin/approvals/launch-gates`
(production), and the release preflight fails while one is open:

| Launch gate | Questions | Typical sign-off |
| --- | --- | --- |
| `vat_toms`: VAT/TOMS and Greek VAT position | A2, A3, A4, G2 | Accountant's written position |
| `operating_licensing_liability`: Wow A Tour operating licensing and liability | A1, A5, G1, G3, G5, G6, G7 | Adviser's written position; insurance in place |
| `supplier_due_diligence`: supplier insurance and licensing inspected | G4, G5 and the supplier documents above | Copies read (inspected attachments) |

Each can be `cleared` or, as an explicit business decision, `owner accepts the risk`; the latter is never shown
as cleared.
