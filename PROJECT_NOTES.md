# Washington Home Search project notes

## Dark Mode — deprecated

Light mode is the only supported appearance for Washington Home Search.

- **Status**: Dark mode is deprecated and unmaintained. Any legacy `[data-theme="dark"]` tokens in `theme.css` or legacy appearance commands are retained only for backwards compatibility and should not be expanded, surfaced in the UI, or treated as a supported feature.
- **Default behavior**: Always load in light mode regardless of OS `prefers-color-scheme` or stale local storage values.
- **UI & QA scope**: Design, style, and verify new features and bug fixes for light mode only; do not add dark-mode toggles or dark-mode QA checks.

## House Hunting Mode — deferred

No implementation or release scheduled. Revisit when there are enough in-person visits to test the workflow. The existing **Tour homes** feature is a photo browser and should keep its name and behavior.

**Goal** — From the shortlist, see today's visits in order, open directions, then capture observations before leaving each house.

1. **Schedule from My progress.** When a user selects **Tour scheduled**, offer an optional date, local time and visit note. Store the date and time in Washington local time (`America/Los_Angeles`). Keep unscheduled homes visible. Never infer an appointment from the stage alone.
2. **Start from My shortlist.** Add a compact **Visits** section for today, upcoming and unscheduled tours. Sort by appointment time. Keep the ordinary shortlist available and avoid adding another mobile navigation tab. Indicate when a saved listing has dropped out of the latest snapshot.
3. **Offer directions.** Let the user choose Apple Maps or Google Maps. Open the destination only on tap. Prefer the full address including ZIP, show it for confirmation and offer Copy address. Avoid sending notes or requesting continuous location access.
4. **Capture a visit.** Reuse the current rating and notes. Add optional pros, cons, repair items and user-entered renovation costs. Use a three-state checklist for roof, moisture, noise, parking, internet and other priorities. Keep unchecked items unknown. Sum only entered costs and label incomplete budgets. Prompt before marking the home **Toured**.
5. **Compare after visits.** Extend the existing four-home comparison with visit observations, cost totals and internet verification. Keep estimates separate from asking price and monthly payment. Preserve previous visits if a home is toured twice.

**Storage and rollout.** Use stable property IDs and a versioned private visit record. Extend local backup validation, merge and restore while accepting older backups. Keep visits out of public snapshots, URLs and shared links. Start with scheduling and directions behind an opt-in control, then add post-visit review and comparison in separate commits. Test phone back gestures, keyboard access, daylight-saving transitions, missed appointments, missing coordinates, relisted homes, denied storage and backup round trips.

## Listing and broadband refresh audit — December 12, 2026

Historical baseline before automated collection. See [the current collection notes](README.md#weekly-collection-on-github) for the implemented process.

The December 9 listing snapshot contains 3,728 homes from 20 market searches. It is a partial return, not a complete MLS feed. The static Pages site reads published bundles. The verification workflow runs on pushes, pull requests and manual dispatches. It does not collect new listings.

**Before automating refreshes**

- Run authorized collection into staging. Compare counts by market to the last accepted snapshot. Flag unexpected empty markets, steep drops, result caps and duplicate spikes for review before replacing anything. A missing result alone does not establish a sale or withdrawal.
- Preserve a dated ID and price baseline on each accepted full refresh. The current published fallback in `previous-prices.js` comes from October 28, 2026. Keep comparisons between complete, comparable snapshots distinct from incremental searches and each browser's last visit.
- Validate public fields, bundle parity, prior IDs and broadband matches together. Publish one reviewed revision and keep the last known good one available for rollback.

**Internet evidence**

- Both existing city filters accept 3,710 homes because they test for nonzero qualifying coverage anywhere in a city. Greenacres and Veradale account for 18 missing city matches. Preserve unknown as distinct from no coverage.
- Of 414 matching ISPMap records, 356 include fiber somewhere in the neighborhood cell. The remaining 3,314 homes have no neighborhood record. ISPMap retrieval was December 9, 2026, using FCC data dated December 31, 2025. The separate city table has no recorded source vintage.
- Add separate filters for city context, nearby technology and address checks. Show provider, technology, paired advertised download and upload, evidence level and data date together. Never combine speeds from different providers into a plan. For shortlisted homes, record the exact unit checked, provider response, date, installation caveats and source privately.
- Refresh neighborhood data separately with authorized sources. Reuse verified cell lookups by cell and source vintage, recheck listing identity and location, and report missing or stale matches. Update the snapshot test to validate the declared vintage and selection rather than hard-coding the current date. Never treat a nearby report as an orderable plan.
