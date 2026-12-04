# RE:OPS — property workspace

A TypeScript property-record workspace deployed as a Cloudflare Worker with D1 persistence. The map, table, and board use the same records and filters; opening a record uses one shared detail editor.

## Architecture and defaults

- **Frontend:** vanilla TypeScript, Vite, and Leaflet. Property data and preferences are not persisted in browser storage. The portfolio map occupies about 70vh on desktop, with a separate subject/nearby map in research. An empty map starts over Philadelphia, populated maps fit their locations, and switching portfolio views preserves the session viewport. A MapTiler account and browser key are required for live basemap tiles; markers and Table/Board remain available without one.
- **Backend:** Cloudflare Workers and D1, signed Cloudflare Access identity, server-side address and AI adapters, and a once-per-minute Cron Trigger.
- **Access:** private records by default, owned by a stable authenticated user ID. Owners can explicitly grant viewer/editor access to another registered user's exact ID. Stamps are display identifiers, never authentication credentials. Editors preserve the original creator; viewers cannot mutate records.
- **Addresses:** The UUID remains the stable property identity; the geocoded address (or entered address, then abbreviated UUID) is its visible label. Historical `name` values remain in property JSON and old audit snapshots but are not required for new properties. US Census geocoding is free, keyless, and US-only. Standard creation requires one valid match or explicit selection of a signed candidate; an unlocated draft requires an explicit checkbox. The legacy `verified` status means a geocoded match, not USPS, rooftop, occupancy, or legal address verification. Census coordinates can be interpolated along a street.
- **Reminders:** timestamps are stored as UTC instants with an IANA time-zone label. Enter an explicit UTC offset matching that zone to disambiguate daylight-saving transitions. Cron delivers durable in-app notifications without an open tab; the browser polls for delivery. Editing a delivered reminder does not reschedule it—create a new reminder for another alarm. No email/SMS channel is configured.
- **AI:** read-only analysis by default. Manual actions and opted-in automatic rules share only selected fields. Results are not executed as instructions and cannot modify records or invoke tools.
- **Theme:** Base Dracula PRO dark colors are mapped to semantic tokens in `src/style.css`: purple actions, cyan links/information, pink focus, green success, orange warnings, red errors, and yellow map selection. User-selected bin/layer colors remain unchanged; map markers carry them on their borders so their labels stay readable.
- **Typography:** Ubuntu Sans Propo uses the proportional [Canonical Ubuntu Sans](https://github.com/canonical/Ubuntu-Sans-fonts/tree/9554af00fb9d438a12c916df8451c10dcedc9b7e) variable Latin WOFF2, vendored unmodified in `src/assets` with its [Ubuntu Font Licence](public/fonts/UBUNTU-FONT-LICENCE.txt), also included in the production build. It is preloaded from the same origin and uses `font-display: swap` with system fallbacks; no third-party font request or CSP relaxation is needed. Only upright weights 100–800 are loaded, with an explicit system monospace stack for JSON records.

## Research before adding a property

The first screen offers **Research property**, **Add property**, and **Existing properties**, with a consistent branded header and a compact mobile **Menu**. Portfolio metrics and map/table/board appear only in Existing properties. Enter a complete US address, select the nearby-data county, and choose a Census match if several are returned. The authenticated, JSON-only `POST /api/research` endpoint validates the signed candidate against the entered address and current user. Research creates no property, enrichment job, or property-linked area history; address matches still use the existing shared Census cache. Results and calculator assumptions live only in the current page session and clear when the query or county changes.

Philadelphia queries use explicit, live-schema-verified projections (2026-12-04), not `SELECT *`. Exact subject statistics use street/ZIP/unit validation only when `PHILADELPHIA_OPA_ENABLED=true`; disabled, ambiguous, unmatched and unavailable responses do not invent owners or valuations. Ad-hoc research additionally requests owner names, tax mailing address and lot dimensions. The background enrichment adapter retains its smaller non-contact allowlist.

Subject history joins the confirmed OPA account to permits, violations, licenses, deeds/transfers, mortgages, board-ups and demolitions, returning the latest 25 per feed without excluding older licenses or unpriced subject deeds. This is a bounded history, not an exhaustive title search. Nearby records use a separate 0.25-mile, rolling two-year sample, with coordinates derived from CARTO geometry. Record-type map toggles, keyboard/click/hover cards, zebra tables and account-persisted column orders apply to this research surface. Overlapping map records share a numbered marker and a scrollable card kept inside the map; zooming separates nearby locations, while coincident records remain together. Records overlapping the subject appear on its marker rather than hiding behind it. Counts are not neighborhood totals or verified comparables. Mortgage documents do not establish refinances, outstanding balances, rates or lender addresses. Deed party lists may group multiple names. Montgomery's parcel feed and Bucks/Delaware permission gates are unchanged.

**Add property** after research preserves the original entered query and signed selection, prefills editable source summaries and up to 20 contact candidates, and saves property plus contacts in one idempotent D1 batch. `POST /api/contacts/matches` suggests only the current user's contacts using normalized name plus mailing address; reuse requires explicit confirmation and never overwrites existing contact details. Phones/emails are manual. Private contacts/link notes are not exposed through property sharing or AI fields. Public source summaries saved in property attributes remain visible to authorized property collaborators. Migration `0009_property_contacts.sql` is required; rehearse locally, and obtain separate approval before any remote migration or release.

The calculator uses **MAO = ARV × target percentage − repairs**, defaulting to 65% (editable). Cash-purchase estimates include editable Philadelphia 3.578% + PA 1% transfer tax (all buyer-paid or 50/50), editable tax basis, buyer-paid TIRBOP sale-rate title premium, and $278.75 deed recording. Sources, as of 2026-12-04: [City tax](https://www.phila.gov/services/payments-assistance-taxes/taxes/property-and-real-estate-taxes/realty-transfer-tax/), [TIRBOP §5.50 effective 2026-11-01](https://patitleratingbureau.org/wp-content/uploads/2026/11/TIRBOP-Rate-Manual-FINAL-APPROVED-11-01-26-4932-5924-1403-v1.pdf), and [City recording fees](https://www.phila.gov/departments/department-of-records/document-recording-and-service-fees/). Title tiers charge per $1,000 or fraction; every rate and a quoted-premium override can be edited. Holding/selling costs are manual, initially zero. Wholesale spread assumes a cash closing and exit at MAO; assignment-only and double-close costs differ. Resale profit deducts all entered costs. Estimates are not legal, tax or investment advice.

## Local setup

Requires Node 22.12+ (Node 24 recommended), npm, and a Cloudflare account for deployment.

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run db:local
npm run build
```

Run these in separate terminals:

```sh
npm run dev:api
npm run dev
```

Open `http://127.0.0.1:5173`. The Vite proxy forwards `/api` to the Worker at port 8787. Development authentication is deliberately loopback-only and uses a fixed development user; never configure `DEV_AUTH` in production. Local records use Wrangler's local D1 database, not fixtures.

```sh
npm run check
npm test
npm run build
```

The tests exercise the Worker against an isolated D1 runtime and frontend state utilities. Build output, local D1 state, secrets, and dependencies are ignored by Git.

## Cloudflare deployment

1. Authenticate Wrangler: `npx wrangler login`.
2. Use the existing release D1 database configured in `wrangler.jsonc`. For a separate account, create a new database with `npx wrangler d1 create reops` and replace `database_id` with its returned ID; do not apply migrations to an unrelated database.
3. Set `APP_ORIGIN` to the exact HTTPS origin where this app will be served.
   Branch Previews use `PREVIEW_WORKER_HOSTNAME` instead: set it to the exact production Worker hostname (without a scheme) so only same-origin requests on `<preview-name>-<worker-hostname>` are accepted. Protect Preview hostnames with Cloudflare Access before serving private records.
4. Create a Cloudflare Zero Trust **Access self-hosted application** covering the entire application hostname, with an explicit allow policy. Set `ACCESS_TEAM_DOMAIN` (hostname only, e.g. `team.cloudflareaccess.com`) and `ACCESS_AUD` to that application's audience.
5. Do **not** set `DEV_AUTH` on the deployed Worker. The API must fail closed when production identity configuration is missing.
6. Before applying the new additive `0007_property_enrichment.sql` migration to the existing database, export and verify a private D1 backup and rehearse the upgrade against an isolated D1 database. Record existing property counts/IDs and `PRAGMA foreign_key_check` before and after. See [migration and release checks](#migration-and-release-checks).
7. After explicit release authorization and a successful rehearsal, apply migrations with `npm run db:remote`. Configure the tile key below before expecting live tiles. Then build, validate and deploy with `npm run deploy` only after a separate production deployment instruction.
8. Check the deployed Access login, create a property with a full US address and confirm its coordinates in D1, move a card, and schedule a near-term reminder. Check Worker logs and Cron events for delivery and address backfill. Cron changes can take several minutes to propagate.

For a first release on `workers.dev`, obtain the account's existing Workers subdomain from Cloudflare and use the exact `reops-ui.<subdomain>.workers.dev` hostname for both `APP_ORIGIN` and the Access application. Protect only this application, not all Workers on the account. Start with an allow policy for the verified account owner's exact email, not an entire domain or everyone. Workers/D1 deployment permission alone does not grant Access application management permission: an Access API `403 auth.forbidden` requires an authorized administrator to configure Access before deployment. Do not deploy a placeholder with incomplete identity settings or enable development authentication as a substitute.

The initial release target, confirmed by the account's Workers subdomain API, is `https://reops-ui.anthonyrvillar.workers.dev`. The historical first release had an empty D1 database; it has since acquired user-created records. Its current rows and migration ledger were **not** changed or rechecked during this expansion. Do not treat the original empty-database inspection as a current production-data count.

The first iteration is deployed at **https://reops-ui.anthonyrvillar.workers.dev** behind hostname-scoped Cloudflare Access. The user-authorized management profile resolved the earlier Access permission blocker. The application allows only the verified account owner's exact email; its actual team domain and audience are configured. Anonymous requests to the root, HTML, JavaScript asset, and API redirect to Access login. Preview URLs are disabled so alternate version hostnames cannot serve an unprotected copy. Production `DEV_AUTH` is absent, the existing D1 database is preserved, and no paid upgrade or unrelated Access policy change was made.

Authenticated production flow checks require the allowed user to sign in through Access; an anonymous redirect check alone does not verify record editing or reminder delivery. Selecting among multiple address matches requires a server-side signing secret; single-match geocoding does not. AI requires the optional credentials documented below.

Automated production-mode integration coverage runs the real Worker bundle against isolated D1 with locally generated RSA keys and mock JWKS, without `DEV_AUTH`. It verifies that valid issuer/audience assertions reach the D1 identity API and a file-backed `ASSETS` service serving repository HTML/CSS, while missing, malformed, wrong-issuer, and wrong-audience assertions reject both asset and API requests. This checks Worker authentication and asset-binding delegation, not a real browser login or Cloudflare's internal static-asset router. The deployed version and bindings, remote migration ledger, exact-owner Access policy, and anonymous production redirects were also checked independently.

Never put API keys in `VITE_*` variables, source files, `wrangler.jsonc`, or committed `.dev.vars`. Back up D1 before schema changes. Configure Cloudflare request-rate limits for the address and AI endpoints according to provider quotas and monitor billing.

## Integrations requiring credentials

### Addresses

Property creation and address edits use the server-side US Census Bureau geocoder at `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress` with the current public benchmark. Enter a complete US street address, city, state, and ZIP for best results; this is not a partial-address autocomplete provider. A single valid match is saved automatically with coordinates in the property's D1 JSON record. For standard creation, multiple/no matches require a selected candidate or an explicit unlocated-draft choice; an upstream outage fails the standard create without saving a false location. Blank-address drafts are still possible when explicitly selected. Editing a located address will not silently discard its coordinates on an ambiguous or unavailable new lookup. No geocoding API key is needed.

```sh
npx wrangler secret put ADDRESS_TOKEN_SECRET
```

Use a cryptographically random signing secret of at least 32 characters (for example 32 random bytes, base64-encoded) for candidate tokens; a shorter value is treated as unconfigured. No coordinates or verification claims supplied by a browser are trusted. Every address search (`POST /api/addresses/search`, used by both the property editor and the research bar) returns signed candidates, and research (`POST /api/research`) accepts only a signed candidate, even for a single match, which the research bar selects automatically. Without a valid signing secret, search and signed selections fail with "Address selection signing is not configured" (503), so properties cannot be searched or researched; saving a property without a selection still geocodes a single Census match server-side, and an unverified draft can always be saved. Lookup errors are shown explicitly. Selecting a match preserves the entered address and separately saves the normalized address.

Apply migrations before using address lookup (`npm run db:local` or, after backing up production, `npm run db:remote`). The D1 `property_gps` table caches public geocoding results, while the property row stores its selected coordinates and status. Address lookup checks this cache before calling Census. The minute-scheduled worker backfills up to five older unlocated properties per run, attributing changes to `system:geocoder` and preserving their edit history; ambiguous or unmatched addresses remain unlocated with instructions to refine or select a result. Provider outages are retried on later scheduled runs. Remove the obsolete `ADDRESS_API_KEY` deployment secret if present.

The geocoder stores house/street/unit/city/state/ZIP components only when Census supplies them; an interpolated range does not become an invented house number. A create request's `idempotencyKey` prevents repeated submissions from creating additional records. An exact entered or normalized address already accessible to the user produces a conflict unless they explicitly opt in to a distinct duplicate; records are never merged by address. When the property is eligible for Philadelphia enrichment, its job is created in the same D1 batch as its row.

### Licensed basemap

The application no longer requests the public OpenStreetMap tile server. It uses [MapTiler raster XYZ tiles with Leaflet](https://docs.maptiler.com/leaflet/) and retains MapTiler and OpenStreetMap attribution. A MapTiler account and an applicable **commercial/production** plan (subject to its current usage terms, quotas and billing) must be obtained separately. Configure a dedicated browser-use key, restricted to the precise production hostname (and any explicitly Access-protected Preview hostname), with MapTiler's domain restrictions:

```sh
npx wrangler secret put MAPTILER_BROWSER_KEY
```

The key is never embedded in Vite source or `VITE_*` variables, but **is returned to an authenticated browser by `GET /api/map/config` and appears in direct tile URLs**: it is a browser key, not a server-only secret. Do not put an unrestricted server credential in this binding. An origin-only cross-site `Referer` supports the provider's domain restrictions without sending the property path or query. There is no tile proxy or CDN license bypass. The default template is `https://api.maptiler.com/maps/streets-v4/{z}/{x}/{y}.png` (512px tiles, Leaflet zoom offset -1). Deployment-controlled `MAP_TILE_URL` may select another MapTiler raster XYZ style on that host; `MAP_TILE_MAX_ZOOM` (1–20) and `MAP_TILE_ATTRIBUTION` (additional escaped text, not a replacement for required credits) are optional. CSP permits the provider's image host only with a configured key. Without a key, `GET /api/map/config` returns `200` with an `unavailable` reason (an expected state, e.g. local development) and the map shows markers without a basemap; an invalid key, URL, zoom or attribution still returns `503`. Tile-load errors surface in the map without retries; no live tile rendering can be claimed before a licensed key is configured and checked in an authenticated browser. Monitor tile volume and quota.

### Exact-property public-data enrichment

The **Load nearby data** action provides proximity context, never a subject-property match. D1 tables store verified property identifiers, per-source jobs, versioned allowlisted source observations and typed source attributes **separately** from user-maintained `properties.data`. Jobs have bounded leases, up to three attempts with backoff/jitter, and explicit `complete`, `manual_review`, `unavailable` and `failed` states. Cron processes at most two jobs per minute and can schedule up to two eligible 30-day refreshes per run; a job marked unavailable while the source gate is off is retried when that gate is approved and enabled. A current-address `manual_review` pauses automatic refresh until a newer job supersedes it; historical reviews for a previous address do not block the new address. Geocoding outages do not block source jobs. Dossier controls request a refresh and reload status; source updates never edit the property, its version, notes or manually entered attributes.

The first implemented exact adapter is Philadelphia's `opa_properties_public` via the City CARTO SQL endpoint. It looks up a previously verified OPA `parcel_number` for the *same* geocoded address, or queries an exact street and 5-digit ZIP; it validates returned street, ZIP and unit and requires **exactly one** matching parcel. Ambiguous, mismatched and unlicensed responses persist only as job statuses, never as asserted property facts. The adapter requests a small allowlist of physical/assessment fields, omitting public owner names and mailing details, and stores each accepted source version with its fetch time, match method, confidence, hash and provenance. Old matches are hidden on address changes; historic observations remain for auditing. There is **no** automatic matching by distance or artificial valuation/score/heatmap.

**OPA lookup remains operator-gated.** It is disabled unless `PHILADELPHIA_OPA_ENABLED="true"` is explicitly configured. The City publishes [custom as-is terms](https://opendataphilly.org/datasets/philadelphia-properties-and-assessment-history/); confirm applicable reuse/storage obligations before enabling or expanding ingestion. The live CARTO schema and curated query projections were verified on 2026-12-04. Other Philadelphia feeds support bounded exact-account **ad-hoc research**, but are not automatically ingested by background jobs. County parcels/zoning remain nearby-only or reference-only; Bucks/Delaware permission gates are unchanged. Source limitations are shown explicitly rather than reported as successful enrichment.

### Migration and release checks

Do not run the migration on a Preview: the configured Preview D1 binding refers to the same production database. Use an isolated local database or separate test binding for the upgrade rehearsal. `npm test` builds a disposable D1 database, verifies upgrading legacy rows through `0007`, foreign-key integrity, exact matching, ownership and idempotent retry behavior. That is not a substitute for checking the production database backup and live provider.

Nearby search snapshots additionally require migration `0008_area_searches.sql`. Back up and rehearse it against an isolated copy before separately approving any remote migration or deployment; without it, nearby searches fail rather than returning unsaved results.

1. With authorized Cloudflare access, record the remote migration ledger, schema, property count and representative IDs **read-only** (`npx wrangler d1 execute reops --remote --command "SELECT COUNT(*) FROM properties"`). Store the results privately; never print user data in PR logs.
2. Export a supported D1 backup to a private, non-repository path (`npx wrangler d1 export reops --remote --output=/secure/path/reops-before-0007.sql`); check that the export completes, is nonempty and contains the existing tables and records. Restrict its file permissions and test restoring it only into an isolated D1 instance.
3. Run `npm run check`, `npm test`, `npm run build`, rehearse migrations against a copy of the pre-`0007` schema/data, and confirm prior IDs/counts and `PRAGMA foreign_key_check` are unchanged. Verify Access authorization, saved hidden-layer preference, new default map layer, marker/dossier interaction and the MapTiler network responses with a licensed key.
4. Only with explicit production deployment approval: back up again, apply `0007` once using `npm run db:remote`, inspect migration ledger and row counts/foreign keys, deploy, and validate tiles and source jobs under Access. Never re-run old migrations or overwrite the D1 database. If a rehearsal or post-deploy check fails, stop and investigate rather than restoring over user data blindly.

### Nearby public data

The shared property dossier includes an explicit **Load nearby data** action. Select Philadelphia, Montgomery, Bucks, or Delaware County. The authenticated, origin-protected `POST /api/properties/:id/area?county=...` endpoint enforces the same owner/member access as the dossier, including viewers, and queries only server-approved public services using the saved coordinates. It does not accept arbitrary upstream URLs or SQL. Loading sends the location to those services and stores a snapshot in the existing D1 database, attributed to the property and requesting user. Snapshots include the searched coordinates, parameters, time, source status and returned records; identical record content is deduplicated. They are not property facts and do not change the property, its AI opt-in, or map layers. Storage is persistent and has no automatic retention policy; operators must monitor D1 capacity.

Philadelphia uses a 0.25-mile (402.336-meter) radius and an inclusive two-calendar-year UTC window through search time; null and future dates are excluded. The fields are `recording_date` (OPA most recent recording, an event-date proxy, not property creation, and realty transfers), `permitissuedate` (permits), `casecreateddate` (violations and board-ups), `initialissuedate` (business licenses), and `start_date` (demolition start, an event-date proxy). These are not a universal added date and may exclude properties without a recent recording. Other counties retain a 500-meter radius without date filtering. Queries return at most 25 records per source, with search time, source attribution, truncation notices, and isolated service errors. Empty results are distinct from unavailable sources. Public data may be stale or incomplete and is not a legal, title, zoning, or flood determination. Sheriff auctions and post-sale distributions are reference links, not scraped auction feeds; verify current details on the source sites. Links omit analytics parameters such as `_ga`.

Philadelphia queries the City CARTO `opa_properties_public`, `rtt_summary`, `permits`, `violations`, `clean_seal`, `business_licenses`, and `demolitions` datasets, plus a second `rtt_summary` query limited to deeds with a recorded consideration of at least $1,000 ("Philadelphia recorded deeds"), so mortgages cannot crowd deeds out of the price summary. Each query orders by distance and then by the unique `cartodb_id`, so identical searches (and recorded snapshots) return the same sample. Montgomery uses County GIS parcels (FeatureServer layer 6). Bucks parcels (layer 0) and Delaware zoning (layer 0) have adapters but are **disabled by default**: Bucks publishes a no-commercial-use/resale restriction, and Delaware's catalog requests permission with no reuse license provided. Obtain the necessary permission before setting deployment variables `BUCKS_PARCELS_ENABLED="true"` or `DELAWARE_ZONING_ENABLED="true"`. Otherwise these appear as reference links with the reason, not empty successful lookups. ArcGIS queries intersect a 64-segment geodesic approximation of the 500-meter circle; parcel/zoning polygons may intersect the area without their centers lying inside it. County selection is explicit, not inferred from an address or asserted to be a county-boundary check.

Review the published [Bucks parcel terms](https://www.arcgis.com/home/item.html?id=3a4d9c4305874312a2a74da7bd55a22d&sublayer=0), [Delaware zoning licensing page](https://delaware-county-pennsylvania-dcpd.hub.arcgis.com/datasets/delaware-county-zoning/about), and [Montgomery parcel terms](https://www.montcopa.maps.arcgis.com/home/item.html?id=228cad7975554088a350bee4caf3ca45&sublayer=6). Montgomery describes its parcels as a free and open, as-is resource.

City data is subject to its [dataset-specific terms](https://metadata.phila.gov/#help/help-faqs/what-are-the-terms-of-use/): the City reserves ownership, provides data as-is, and assigns responsibility for use and display; the published terms do not expressly prohibit storage. Review the applicable terms and live dataset schemas before production use. Test coverage uses mocked public responses. The Bucks floodplain viewer remains a reference link; no flood-zone determination is inferred from parcels. The supplied Berks auction link is retained as a supplemental reference outside the four-county proximity coverage.

### AI

Configure a trusted HTTPS analysis service using the adapter protocol implemented in the Worker:

```sh
npx wrangler secret put AI_ENDPOINT
npx wrangler secret put AI_API_KEY
```

The endpoint is deployment-controlled, not record-controlled. It must honor the supplied idempotency key to avoid duplicate upstream work on retries. It receives a JSON analysis request and must return a JSON string in `result` or `output`, or OpenAI-style message content. Provider responses are stored and displayed as untrusted text. Opt-in rules authorize analysis only, not record changes or external actions. Set defaults **before creation** to analyze new records; per-record rules govern subsequent field and reminder events. Without a configured adapter, AI requests fail clearly rather than producing simulated results.

The generic adapter uses bearer authentication and an `Idempotency-Key` header, with `{ "instruction": "...analysis-only...", "fields": ["enteredAddress"], "record": { "enteredAddress": "Selected entered address" }, "tools": [] }`. A minimal response is `{ "result": "Plain-text analysis" }`. Existing opted-in legacy `name` rules remain supported and send the address if a new property has no historical name. This is a provider-independent service protocol, **not** a drop-in request to a raw OpenAI/Anthropic chat endpoint; deploy a trusted adapter that translates it into your provider's API. Credentials and that provider-specific service are not provisioned by this repository.

## Scope and operational limits

This repository is an initial implementation, not a claim that external services have been provisioned. Production requires D1, Access, a licensed MapTiler key and deployment configuration. Matching the inaccessible visual reference, team-wide tenancy/role administration, additional notification channels, write-capable AI agents, underwriting/valuation and real deal scoring are not included. Sharing is an explicit per-record grant, not a global shared workspace. OpenStreetMap contributes underlying map data with required attribution; MapTiler supplies the licensed basemap tiles.

Layer data is Cloudflare-hosted. The initial approved reference source is D1's `layer_points` table, using `latitude`, `longitude`, and `label`, with `category` and `status` as filterable attributes. The layer dialog accepts an optional JSON import of up to 200 locations. For later bulk imports, use trusted D1 administration with the layer ID and owner ID. The owner ID is a stable Access identity, not an email or stamp. Multiple layers have independent colors and visibility. Adding other table shapes requires a reviewed server-side source adapter; arbitrary SQL and URLs are intentionally disallowed. Non-property layer features are reference data, not editable property records.

Reminder delivery is minute-resolution, not a real-time alarm guarantee. Inspect failed jobs and provider limits before retrying. Local loopback identity is for development only; security acceptance in production includes exercising Access with separate users and verifying that one user cannot read or update another's records.
