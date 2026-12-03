# Historical trade prices through the existing Tibber connection

This feature reuses the app's GraphQL personal access token (`tibberToken`), configured home (`tibberHomeId`) and source revision. It requires no Data API access, OAuth login, client registration, additional credential or cloud callback. The existing today/tomorrow quarter-hour consumption-price fetch and meter-consumption sync remain independent.

## Setup and source

Save the existing Tibber settings as usual. If the home field is blank, a successful ordinary price fetch can supply its single selected home through its revision-bound cache. Multiple homes require an explicit Home ID in the existing settings. In **Tibber – historiska köp- och säljpriser**, confirm that this home represents the same meter/plant as Sigenergy, then fetch history. Token/home changes require confirmation again and prevent old cached results from being used.

The source is [Tibber's official GraphQL schema](https://developer.tibber.com/api/reference.md): `Home.consumption` and `Home.production`, requested with `resolution: HOURLY`. Both expose `from`, `to`, `unitPrice`, `unitPriceVAT` and currency, with consumption/cost or production/profit. Production availability depends on the account and settlement data may arrive late. The finest documented production-history resolution is hourly; this integration does not claim quarter-hour export prices or future production prices.

The app uses finite SEK `unitPrice` as returned. It does not derive price by dividing profit by energy, copy the purchase price into a missing payout, reconstruct spot prices or add `unitPriceVAT` again. Where quantities and amounts are supplied, their product must agree with the unit price within a small rounding tolerance; inconsistent records are rejected. `unitPriceVAT` is a reported amount per unit, not a VAT percentage. The schema describes consumption cost as including applicable VAT and excluding some fees/rewards where applicable; these fields are not proof of a complete bill. Missing or contract-specific components remain outside the default reported-price calculation.

## Honest hourly comparison

The app groups four consecutive complete, closed directional energy quarters into a UTC-aligned hour matching the source interval. Each quarter must already meet the directional history eligibility rules. Missing, open, legacy or partial quarters prevent the hour from qualifying. A matched hour also needs both consumption and production prices, including when one energy direction is zero. Missing prices remain missing.

The effective hourly unit price can reflect the actual meter's within-hour consumption/export pattern. Applying it to energy integrated from Sigenergy samples is **indicative**, not exact quarter-hour settlement. Opposing within-hour patterns and sampling differences can affect the result. The UI and API identify `HOURLY`, `historical-effective-unit-price` and `indicative-hourly`; `financiallyComparable` always remains false. These effective prices cannot support ranking hypothetical battery scenarios without a verified comparable price/energy model.

Totals describe only matched hours: observed import kWh × reported purchase unit price and observed export kWh × reported production unit price. Signed/negative prices are preserved. The UI exposes matched hours, missing price hours, incomplete energy quarters, gaps and complete quarters left outside whole hours. Empty coverage produces no cost totals. This does not backfill energy history or calculate battery savings.

## Dated separate network components

Network/tax/export terms now come from immutable dated cost snapshots, as described in [economic replay](economic-replay.md). Save the existing draft cost/tariff forms, then explicitly publish their effective date and component confirmation. Editing today's draft does not reprice older periods. No date is inferred from `checkedOn`. The previous undated network option requests a dated snapshot after upgrade; a timeline gap is reported rather than filled with current rates.

For each covered hour, a dated snapshot can add separately confirmed purchase tax/grid fees with purchase VAT and final export benefit/fee without extra purchase VAT. Supplier additions are not automatically duplicated. The observed ledger still excludes fixed fees, demand charges, wear, rewards and counterfactual savings. Separate replay results show wear and preliminary demand costs with explicit model and price limitations.

## Scheduling and failure behavior

A five-minute timer checks eligibility after confirmation. Requests cover the retained observed history, at most 32 days, and only closed hours. On the first eligible sync after installation or upgrade, the app requests the full window. It reconciles that window again on the first eligible sync at least 24 hours after the last successful full pass, so late corrections can replace earlier values. The timestamp is stored with the price cache and survives restarts.

Between full passes, the app selects closed UTC hours missing a purchase price, sale price, import volume or export volume, including newly closed hours. A reported zero counts as data. A price omitted in the last response for its hour is requested again even when an older value is available for display. Adjacent missing hours share a request. Each incremental sync selects at most the four newest disjoint ranges to bound API traffic. Older holes get another opportunity when newer holes fill and all are included in the daily reconciliation. Each batch checks the selected home once and splits ranges into pages of at most 744 hours using GraphQL variables and the fixed HTTPS endpoint. A failed page leaves the previous batch published. The CPU log's **Begärda Tibbertimmar** column counts the hours requested across history pages, including attempted pages that fail. Currency, timestamps, interval length, quantities, bounds and conflicting duplicates are validated. No provider pagination URLs are followed.

The sync finds the oldest retained closed quarter from the local archive index. If the retention boundary cuts through a day with gaps, it reads that day's blocks until it finds the first eligible quarter. A closed quarter can also still be in the open checkpoint just after rollover. Installations with a pre-archive snapshot use the existing energy-history reader. The memory log records `tibber-window-start` and `tibber-window-done` around this lookup when a confirmed sync is due.

After a complete response, price history becomes due five minutes after the next hour boundary; the existing five-minute timer performs the fetch. This includes newly closed hours without waiting a whole day. Existing successful daily deadlines are shortened automatically when this version starts. Missing prices/production or failures normally retry after an hour; `Retry-After` on rate limiting can change this, bounded to a day. The manual refresh respects backoff. A failed fetch retains the previous valid cache. Partial successful responses merge per hour and direction, retaining previously reported values when the latest reply omits them, applying newly reported corrections, and pruning outside the retained history window. Missing values are never synthesized from the other direction or from current spot prices. An incomplete upstream response remains partial and is retried even if older cached prices cover some omissions. The bounded cache holds at most 768 normalized hours/2 MiB. Status exposes its fetch time and next attempt, never the token, source fingerprint or home ID.

During a fetch, the status API reports `fetching` from memory. The app persists the final outcome and its retry deadline when the fetch completes, including partial responses and errors. If the app restarts mid-request, the next eligibility check uses the last completed outcome and the published cache. It ignores any `fetching` marker left by an older release.

Credential/home changes invalidate cached visibility and pending requests, including changes before the app's source listener runs. Shutdown blocks later writes. Errors omit provider response bodies and credentials. Existing GraphQL credentials and caches are not altered. The private API comprises `/tibber/history-prices/status`, `/confirm`, `/components`, `/refresh` under `/tibber/history-prices`, plus `/economics/observed`; all manifest routes use `public: false`.

## Local price archive

Each UTC day has up to 24 hourly price and meter-volume records under `/userdata/tibber-history`. The app stages changed days as private JSON files and publishes their checksums, completion masks, fetch timestamps, unresolved price hours and final sync status in one settings write. The timer can check coverage from this index. Identical replies only advance metadata. Published files are read on demand and obsolete files are removed after the index commit.

On upgrade, readers use the legacy settings cache until the first eligible successful publication. An interrupted migration or failed batch leaves the previous data available. The next successful commit cleans up unreferenced files. The daily full pass still checks for corrections in earlier hours.

The diagnostic journal records failed and partial fetches and the first complete result after a problem for the same source. Routine successful checks update the saved status. The memory log measures the day-file writes, journal and index publication separately. The byte counter includes newly published day payloads, including migration copies. The changed-hour counter counts distinct hours whose prices or meter volumes were added, corrected or expired.

## Verification

Synthetic tests cover existing-token request headers, home selection and source binding, bounded windows, negative prices, VAT amounts, missing production, duplicate/malformed data, hourly grouping, retry/cache behavior, pending-request invalidation and private routes. Browser checks exercise confirmation, optional components, partial coverage and failure states without account data. Homey build checks verify runtime/UI files and authenticated routes are packaged.

Live production-field availability, account-specific component semantics and comparison with actual billing remain owner verification steps after installation. No physical or household observations are published here. Issue #10 stays open for verified scenario pricing, matching battery boundaries and runtime financial comparison.

## Meter-volume fallback

The same requests also retain independently validated hourly import/export volumes, including when prices are not yet available. A missing whole Sigenergy energy hour can use both reported meter directions as a labelled hourly fallback for the observed-cost underlay. It never creates four quarters or fills battery/PV/SoC history. See [energy-gap recovery](gap-recovery.md) for source precedence, confirmation, retention and limitations.
