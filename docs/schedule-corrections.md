# Chania schedule corrections

`src/data/imported-schedules/chania.json` has no provenance field that is safe to use (`notes` exists in the
type but is never rendered, and adding it would change page payloads), so corrections are recorded here.

## 2026-10-30 — five Princess rows

Each row was verified against the saved raw cruisetimetables.com pages
(`mediterranean-shore-excursion/data/ship-schedules/raw/chania/`, scraped 2026-08-09), the live
cruisetimetables.com port-day page, and at least two independent itineraries. Every source agreed. The Souda
port authority (soudaport.gr/cruise-timetables/) has not published a 2027 programme yet (page last updated
26/01/26). princess.com voyage pages render client-side and gave no itinerary text.

| Date | Ship | Was | Now | Sources |
|---|---|---|---|---|
| 2027-06-06 | Enchanted Princess | 07:00–17:00 (10h) | 08:00–18:00 (10h) | raw 2027-06 offsets 000/011; cruisetimetables.com/visitingchaniacrete-06jun2027.html; cruiseweb.com (11-night from Piraeus, 1 Jun 2027); cruisekings.co.uk (depart 01 Jun 2027); okcruise.com/cruises/44475 |
| 2027-07-03 | Sun Princess | 07:00–18:00 (11h) | 08:00–18:00 (10h) | raw 2027-07 offsets 000/011; cruisetimetables.com/visitingchaniacrete-03jul2027.html; cleancruising.com.au (U725 and 31-night, dep 24 Jun 2027); cruiseally.com (21-night, 24 Jun 2027) |
| 2027-07-09 | Sun Princess | 07:00–18:00 (11h) | 08:00–18:00 (10h) | raw 2027-07 offset 011 and 2027-08 offset 000; cruisetimetables.com/visitingchaniacrete-09jul2027.html; cleancruising.com.au (U726); cruisebound.com/sailing/101298; cruisekings.co.uk (depart 04 Jul 2027) |
| 2027-08-25 | Sun Princess | 07:00–17:00 (10h) | 08:00–18:00 (10h) | raw 2027-08 offsets 021/031; cruisetimetables.com/visitingchaniacrete-25aug2027.html; cleancruising.com.au (U731); cruise.veltra.com/en/cruise/PCL-U731; cruisesheet.com (7-night, 22 Aug 2027) |
| 2027-09-06 | Enchanted Princess | 07:00–16:00 (9h) | 07:00–17:00 (10h) | raw "Sept 2027" offset 000; cruisetimetables.com/visitingchaniacrete-06sep2027.html; cruisesheet.com (10-night, 4 Sep 2027); costcotravel.ca (PCLENCEUR20270904); okcruise.com/cruises/49985 |

The old values look like an import mix-up (other ships calling the same week with those times). Titles,
URLs and every other row are unchanged. The pages affected are the June, July, August and September 2027
month pages, the 2027 year page and the Chania schedule hub, if it lists these dates.
