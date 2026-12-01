# History format and sampling

Quarter-hour records introduced by issue #5 retain `schema: 2`. The history API assembles a schema 3 snapshot from the open quarter, closed days, summaries and events. The quarter archive uses bounded file storage on Homey Pro.

### Storage on Homey

Closed quarters are stored in binary gzip files under an installation-specific random directory in `/userdata`. Each hour is keyed by its UTC start, including both occurrences of a repeated local hour. A Stockholm-day index identifies the active hour files. A separate gzip manifest commits the open quarter, counter checkpoints, day indexes and summary revision together. The retained measurement schema and the size limit apply to the reconstructed history. Manual exports still contain ordinary JSON.

The household forecast reads four household-energy values per UTC hour from the day index. A number is the full-coverage energy in Wh, including a measured zero. A missing or partially covered quarter is stored as null. The forecast reuses each day while its published index hash matches. A late counter repair or history restore changes the affected index. Older indexes without these values are read from their original blocks on first use after startup and gain the values when that day is next written.

The battery planner keeps only the quarter inputs it uses from the rolling seven-day window in a per-day memory cache. It reuses solar and charger energy, grid phase peaks with their meter binding, and five-minute battery levels while the published day hash matches. Each plan applies the current source settings, fuse, import limit and battery telemetry. New closed quarters and repairs invalidate the affected days. A restart rebuilds the cache from the quarter archive.

On upgrade, readers use the published revision while storage changes. Each minute migrates up to four legacy block settings. The app verifies the compressed bytes against the committed hash and reads back each copied file before releasing its source setting. Older day payloads are split into hourly files as checkpoints run. Frozen pre-schema settings, when present, are preserved as compressed evidence files. After migration, app settings retain a format marker and the archive directory identifier. Export a JSON backup before downgrading. Older versions cannot open file-backed history.

### Gateway diagnostics

Raw gateway samples use up to 24 binary gzip files under Homey Pro’s `/userdata`, with an installation-specific random filename prefix. Each file covers a UTC hour of the day. During rollover it can hold the unexpired tail of yesterday’s hour and the start of today’s. Samples retain their timestamps and full measurement precision. The five-minute charts read the files on demand.

Each minute the app checkpoints changed hours by writing a temporary file and renaming it over the previous file. An abrupt restart can lose samples since the last checkpoint. During upgrade the app reads existing plain or compressed hourly settings, migrates changed hours and up to one additional pending hour per checkpoint, then clears each old payload after verifying and committing its file. A restart midway resumes migration. The manual quarter-history export does not include these 24-hour diagnostics. Older releases cannot display samples already moved to files.

## Record fields

| Field | Meaning |
| --- | --- |
| `t` | Start of the UTC-aligned quarter, in epoch milliseconds |
| `counts` | Number of accepted finite observations for each field (`gridW`, `pvW`, `essW`, `soc`, `evW`, `evSoc`) |
| `sum`, `min`, `max` | Per-field observation statistics; missing fields are omitted |
| `n` | Number of append calls with at least one accepted observation; retained for compatibility, never the denominator for field averages |
| `gridWh`, `pvWh`, `essWh`, `evWh` | Signed trapezoidal energy integrals; absent until an eligible observation pair exists |
| `importWh`, `exportWh` | Nonnegative directional grid integrals for newly observed segments; both may be positive within one quarter |
| `directionalCoverageMs` | Duration covered by those directional integrals; missing means unknown, not zero |
| `coverageMs` | Integrated grid-power duration in this quarter; EVDC samples do not affect it |
| `fieldCoverageMs` | New per-power-field coverage for gridW/pvW/essW/evW; absent legacy coverage is not inferred |
| `essCoverageMs` | Battery integral coverage recorded for new ESS observation pairs; full 900,000 ms is required by the balanced replay, independently of grid coverage |
| `legacy` | Original older record, only when new observations overlap its quarter; retained for export, excluded from the new record's statistics and energy |

For each field, the displayed sample mean is `sum[field] / counts[field]`. It is a sample mean, not a time-weighted mean. Missing counts or missing observations produce an unknown value, not zero. An observed zero still counts as a real value.

## Continuity and energy

Each field keeps an independent in-memory timestamp/value anchor. Plant and EVDC samples may arrive separately, including at the same timestamp. A duplicate or backward timestamp for an already observed field is ignored; a complementary field at that timestamp may still be accepted. An explicit invalid value breaks only that field's continuity; an absent field leaves its stream untouched.

Energy is integrated only between valid observations within 1.5 configured poll intervals (15 seconds by default, capped at 60 seconds). Linear interpolation splits short intervals at quarter boundaries; each segment contributes only to its own quarter, without dropping or double-counting the boundary interval. Longer gaps are not filled. Grid continuity also breaks on reader/connection changes, failed plant reads and off-grid/unknown grid-mode samples. These events cannot bridge a brief gap just because its duration is below 60 seconds.

For new grid observation pairs, import and export are integrated separately. An interval that crosses zero is split at its linearly interpolated crossing before the positive and negative triangles are accumulated. The existing signed `gridWh` is retained, so `importWh - exportWh` equals it when directional coverage spans the entire net-energy coverage. This is an approximation from sampled power, not an inverter meter counter or settlement measurement; sub-sample changes remain unknown. Native Homey Energy cumulative registers and Tibber references are separate sources.

When newly observed segments overlap an existing net-only schema-2 quarter, its net energy and old coverage remain intact. Directional fields describe only the newly observed portion and have their own coverage. Old import/export volumes are not inferred from the sign of old net energy. Economic eligibility requires a closed quarter with full 900,000 ms of both net and directional coverage and consistent finite directional totals. A full net-coverage quarter with only partial directional coverage stays excluded. An energy-only boundary segment can exist without an observation count in that quarter.

Flushing retains in-memory continuity; app restart does not. New observations after restart can add statistics to an existing schema-2 record, but no energy is inferred over the restart gap. Per-field duplicate/backward rejection applies within the running instance; old observation anchors are not reconstructed from persisted aggregates.

## Existing history

Older records have no reliable per-field counts, so settings and widget views do not derive means from their shared `n`. Earlier quarters remain unchanged. If new samples overlap an older active quarter, the original record is saved under `legacy` and a separate schema-2 record accumulates only the new observations. Its coverage therefore remains partial until genuinely observed; old coverage is not borrowed to qualify an hour for tariff calculation.

This does not retroactively repair older energy integrals or daily totals. Older, non-overlapping records continue to be retained/exported and existing calculation modules may still use their recorded energy/coverage. The storage, daily aggregation and restore rules below implement the next stage of issue #6. The fix does not validate tariffs, financial accuracy, hardware register profiles or the Dashboard runtime.


## Checkpoints and retention

The file manifest holds the current quarter, meter checkpoints, revision, timestamp and references to the published day indexes and summary metadata. A normal minute with pending samples replaces this single manifest. A quarter rollover or historical repair stages changed blocks in their inactive storage locations, then atomically renames the new manifest into place. Pending measurements are cleared after publication. If a write fails, readers can still use the previous committed revision and the running process can retry. Restart recovers the published revision. Samples lost before publication require fresh counter evidence for recovery.

Each day index identifies gzip-compressed hour blocks by UTC start, published storage bank and checksum. The two local hours at the autumn clock change have distinct keys. A range query decodes only overlapping hours. Existing daily blocks stay readable and convert when the writer next updates that day. The export format is unchanged. Versions before the hourly archive cannot read its new root. The battery planner streams closed quarters once to calculate per-time-of-day medians, phase peaks and measured charge levels. It shares that profile between minute runs and reads current state of charge separately. A new quarter, a closed-history revision or a change in the relevant sources refreshes the profile. Import, export and storage-budget compaction can read the full retained history. When a checkpoint approaches the 4 MiB limit, compaction targets 16 KiB of headroom using the existing oldest-first order for optional detail. Quarter energy totals are retained.

Detailed retention is 32 days, capped at 3,072 UTC-aligned quarters. This accommodates a full 31-day Stockholm calendar month, including the extra autumn DST hour. It does not retain all prior billing months indefinitely or manufacture missing intervals. Export completed periods if you need their raw detail later.

Daily records use schema 3 and Europe/Stockholm dates. Each contains energy totals, observed slot count, grid coverage, expected day duration, observed peak, sourceFrom/sourceTo and legacySlots. A complete day requires all its quarters and full grid coverage with no legacy slots. Optional directional daily totals and their coverage sum only observed directional segments; they do not change the existing net-completeness status. Daily directional volumes may therefore remain partial even when net coverage is complete. Displayed daily energy totals are rounded to hundredths of Wh, while directional coverage remains exact. A spring day expects 92 quarters, an autumn day 100. Other days and gaps remain partial. Recalculation must cover at least the old source range, observed slot count and coverage; a retained suffix or sparse subset cannot truncate an archived total. Days are retained by calendar date for 730 days.

On first successful flush, the new state is built from the old history keys. Their contents are retained as migration evidence in files; runtime calculations and views read the published file archive thereafter. Old UTC daily records are kept in legacyDaily, not relabelled as Stockholm days. New local totals can be reconstructed only from raw records still available. Older energy/daily errors are not retroactively repaired. A JSON export from the current version provides a portable copy of the retained history.

Events remain capped at 500; identical events are deduplicated on timestamp, type and permitted details. Backup-mode events trigger an immediate history flush. Ordinary samples are flushed once per minute when there is pending data. Idle minute checkpoints also advance an unfinished storage migration.

## Export and restore

Both app settings and `HistoryStore.export()` now use the same authenticated backend export, with these top-level fields (synthetic format example):

```json
{
  "format": "com.local.sigenergy.history",
  "schema": 6,
  "timezone": "Europe/Stockholm",
  "exportedAt": "2026-06-10T00:00:00.000Z",
  "slots": [],
  "daily": [],
  "events": [],
  "legacyDaily": []
}
```

The settings page selects a local JSON file, asks the server for a preview, then offers a separate merge action. No import is applied by selecting a file. Preview includes live pending data without writing it; apply recalculates against the current state. Existing quarters and archived days win conflicts, and overlapping energy is never summed. Raw records outside the retained window are not restored to that window, but valid daily summaries may remain within daily retention. Daily summaries are recalculated only when the available source is at least as complete as the archive.

Canonical schema-3 history exports remain accepted without directional fields. Exports use schema 11 for phase current, schema 10 for household energy, schema 9 for EVAC observations or energy, and schema 8 otherwise. Schema 8 introduced partitioned counter recovery; schema 6 introduced independent power-field coverage; schema 5 introduced independent battery coverage and schema 4 introduced directional energy. Valid schema-4/5 files remain accepted without inferred missing coverage; older app versions cannot read these new backups. The in-memory/stored state and daily record schemas stay 3, and quarter record schema stays 2. Keep a backup made before upgrading if you need to downgrade. Directional fields must appear as a complete nonnegative pair with finite coverage no greater than net coverage; complete directional coverage must agree with signed net energy.

Legacy schema 1/2 exports are accepted in either the slots/daily/events form or the old settings-page historySlots/historyDaily/historyEvents form. All three collections are required. Unknown versions/fields, credential-bearing fields, malformed dates, future records, unaligned/duplicate quarters, inconsistent counts, impossible coverage, excessive counts and invalid nested legacy data are rejected before any write. UTC daily summaries from legacy files go to legacyDaily. Unknown fields are rejected rather than silently applied as settings.

Restore only merges history; it never restores hosts, API tokens, charging configuration, operation mode or hardware controls. Inverter state writes publish the same checkpoint index; the combined meter backup has the separate-commit boundary below. A failed apply can be retried without adding overlapping energy twice. The format records observed aggregates, not authenticity or meter calibration; an externally edited but structurally valid file is not verified hardware evidence.

Routes in api.js are authenticated (`public: false`): GET /history/export, POST /history/import/preview and POST /history/import. They follow the [Homey App Web API](https://apps.developer.homey.app/advanced/web-api) and [settings-view API](https://apps.developer.homey.app/advanced/custom-views/app-settings) contracts.

## Size budget and measurements

The new snapshot has an explicit 4 MiB serialized-JSON budget. Import files are limited to 8 MiB, with stricter collection and final merged-state bounds. A budget error leaves committed history intact; no old data is silently deleted to make an oversized import fit. The frozen migration keys occupy additional space and are not included in the new snapshot budget. Manual exports contain private usage patterns and must be kept private.

A synthetic 32-day fixture with all six observation fields, directional grid energy and independent ESS/all-power-field coverage produces 3,072 quarters and 32 daily summaries in 1,777,777 serialized bytes, with one canonical write. This is a local in-memory test, not a Homey performance/storage measurement. Run `node scripts/benchmark-history.js` to repeat it without accessing Homey or private data.

The budget is an application policy, not an established Homey storage ceiling. Tests inject write failures and restart the store against committed snapshots. Full-window storage latency, a new-format physical restart, browser/API transport of large exports, and physical preview/restore still require staged testing after review. Issue #6 remains open for that verification. [Homey's persistence documentation](https://apps.developer.homey.app/the-basics/app/persistent-storage) says app settings survive restarts and are deleted on uninstall; no database, automatic external backup or durability guarantee is inferred.

## Combined backup and meter archive

The authenticated settings-page export wraps the existing inverter history in `{format: "com.local.sigenergy.backup", schema: 1, exportedAt, history, meter}`. `history` uses the schema-8 through schema-10 export described above; `meter` is null or the validated 13-month `tibberConsumptionArchive`. Existing schema-1–10 history-only files remain accepted and do not alter meter references. Compact JSON keeps a valid maximum-budget bundle below the 8 MiB file limit. The meter archive has its own 1 MiB budget; the inverter snapshot retains its 4 MiB budget. These are application limits, not measured Homey storage guarantees.

Preview validates both sections before any write and reports retained meter month/hour counts, overlapping hours and whether rebinding is needed. Existing meter hours win overlaps, missing hours may be filled, and energy is never summed twice. The 13-month retention window also applies on import; expired months are not reintroduced. A later successful Tibber fetch can still replace a monthly snapshot with provider corrections.

The backup contains a random configuration revision, not a token or connection fingerprint. If its revision differs from the current Tibber configuration, restore is blocked until the user explicitly confirms that the file belongs to the currently configured home. A saved Tibber token/configuration is required. This confirmation is a user assertion, not independent home-identity verification. Preview and apply recompute the binding against current settings. Never rebind another household's data. No credentials, hosts, cost contracts, operation mode, device controls or scheduler success/error state are restored.

Inverter history and meter archive are separate settings commits, **not one atomic transaction**. Both sections are validated before either write. The meter archive is written first; if that write fails, inverter history is untouched. If the later inverter write fails, the API explicitly reports that meter references were saved and instructs the user to retry the same backup. Existing-wins merges are idempotent, so retrying completes the operation without double-counting. Pending live inverter samples are preserved on a failed history commit. A complete-success response is returned only after both commits finish. A process interruption between commits has the same retry requirement; keep the original backup until recovery is confirmed.

The Dashboard continues to show only the current-month summary. Retained prior-month hourly references are in the private export and can be evaluated through `getMeterDemandCharge(month)` with the currently configured tariff; they are not archived tariff contracts or final invoices. Full archive/restore transport and failure recovery on physical Homey remain to be verified after release. Issue #6 remains open.

## Dated economic comparison

The independent ESS coverage field, dated cost/tariff archive and balanced replay are described in [economic replay](economic-replay.md). Older energy is retained but not promoted to complete battery coverage. Export schema 6 is not readable by older app versions; retain a pre-upgrade backup for downgrade. Dated cost versions have a separate private export and are not part of the combined history/meter backup.

For coupled solar/EV modeling, see [coupled solar replay](coupled-solar-ev.md). Its independent PV requirement starts with newly observed covered segments; missing legacy PV coverage is not inferred from battery/net coverage.

## Version 7: separate counter recovery metadata

Version-7 exports carry optional `counterRecovery` metadata per quarter while preserving the original sampled integrals and counts. Stored snapshot schema 3 and quarter schema 2 remain unchanged. Versions 1–6 are still accepted without invented recovery metadata. Old app versions cannot restore version 7; retain a pre-upgrade backup for downgrade. See [energy-gap recovery](gap-recovery.md) for the correction projection, eligibility and timing limits.

## Partitioned counter recovery (export version 8)

Version 8 adds optional `counterRecovery[channel].parts` for recovery spanning one quarter boundary. Each part records its clipped interval, recovered duration, correction, collection margin and optional `allocation` evidence (`method`, source `from`/`to`, the two `missingMs` values and original residual `correctionWh`). The `missing-time-proportional` allocation preserves total residual energy while explicitly estimating its distribution. Aggregate fields must exactly match the ordered non-overlapping parts, within the floating-point energy tolerance. Raw coverage plus estimated coverage cannot exceed a quarter.

Versions 1–7 remain accepted. Version-7 ordinary corrections remain valid; partitioned parts require version 8. Current overlapping records still win during import. A quarter retains only its validated share when its companion ages out or is absent from an import; it never receives the entire counter delta. Stored snapshot and quarter schemas are unchanged. See [recovery eligibility and limitations](gap-recovery.md#allocation-across-one-quarter-boundary).


## EVAC consumption (export version 9)

EVAC power uses its own `evacW` observation, `evacWh` integral and `fieldCoverageMs.evacW`. These fields are optional. Older data has unknown EVAC coverage. Daily `evacWh` sums the observed quarter integrals when present. The charger's lifetime meter can estimate missing energy after subtracting the already integrated portion. Exports with EVAC fields require version 9; the canonical stored-state schema remains 3.

## Household energy excluding EV charging (export version 10)

The opt-in V2.9 profile reads register `30228` on plant ID 247 as U64 in hundredths of a kWh. The meter follows the plant poll interval (10 seconds by default). The household meter can also recover gaps up to 15 minutes from two valid readings of the same source. A local endpoint (timestamp, count, source fingerprint and meter epoch) is committed with the quarter data in the same settings write and survives a restart. Checkpoints are excluded from backups. Source changes, history imports, counter resets, implausible jumps and longer gaps start a new series. A zero delta still establishes coverage. After a reset or large jump the next valid reading becomes a fresh anchor.

The separate optional quarter fields `householdWh`, `householdCoverageMs` and `householdEstimatedMs` carry the energy and its coverage. When a valid counter delta spans a quarter boundary, time-proportional allocation preserves the interval's energy and marks the affected duration estimated. Export version 15 additionally records `householdRecoveredMs` when a bound meter bridges a delayed read, transient failure or restart. This is a subset of covered time. Within one quarter the counter supplies its energy directly. Across adjacent quarters the allocation is estimated. Five-minute values use the same delta and indicate when a split crosses a five-minute boundary. Without two valid endpoints the missing energy stays unknown. Neither the stored schema nor grid/battery/solar/EV energy fields change. The series is kept with the normal quarter retention and is excluded from historical replay, native Homey Energy and daily totals.

## Phase-current observations

The optional quarter field `phaseCurrent` stores household grid current. Older backups may also contain historical inverter currents. Each point has a connection fingerprint, measured coverage in milliseconds, time integrals in ampere-milliseconds, and observed current peaks. Arrays are ordered L1, L2, L3. Dividing each integral by covered time gives that phase's average current. Bracketing peaks are applied to both quarters when a sample interval crosses a boundary. Invalid reads, source changes, app restarts and gaps longer than 60 seconds break continuity. Measurements for different bindings are kept out of the same source slot. Phase observations are included in the same canonical history write and backup. They have up to 32 days of retention. At the 4 MiB storage limit optional detail in the oldest quarters is dropped to preserve energy history. Phase currents are independent of energy in kWh and do not feed daily totals.

Optional meter-flow aggregates require export version 12. Each quarter retains synchronized coverage in milliseconds, directional watt-hours and the sum of estimated source-to-load links calculated per counter interval. An interval crossing a quarter or local day boundary contributes in proportion to elapsed time on each side. Stored power and household-energy series remain independent. The 32-day quarter retention and 4 MiB budget also apply to these aggregates. Under storage pressure the oldest optional flow links can expire earlier. Complete quarter meter totals remain available to calculations for the quarter’s retention period. Exports containing these totals without links use version 13. Backups with earlier versions remain readable.

### Acquisition and reuse

The plant and enabled charger power readers run on the configured poll interval (10 seconds by default). Native Energy devices and Dashboard consumers use their existing readings. The same poll reads the shared V2.9 plant counter block. Optional battery telemetry runs every five minutes. The history writer flushes pending changes every minute and on shutdown. The current quarter and references to the indexes for closed quarters are stored in `historyState`.

A successful wide read supplies every available native counter, the household meter and the flow calculation. An unavailable field stays missing for dependent consumers. A reader receiving Modbus illegal-address for the whole block uses individual register reads thereafter, until the reader is recreated. The charger-unit registers supply device-level readings, including session energy. They can have a different measurement boundary from plant totals.

When the household and flow streams record exactly the same energy and covered duration, the stored quarter refers to the household entry in the flow block. The history store expands the reference for consumers and portable exports. Standalone household measurements remain available when their coverage differs. Raw power observations, meter energy and estimated flow links describe distinct quantities.

Energy calculations share `HistoryStore.getEnergySlots()`. For quarters with complete synchronized counter coverage and complete corresponding raw grid or ESS coverage, the common view uses meter deltas for grid import/export and net battery energy. Otherwise it applies existing validated gap corrections to sampled energy where available. Selected PV and charger-unit measurements retain their configured boundaries. Raw diagnostics and archived raw daily summaries keep their original measurement basis. Tibber settlement data retains its separate hourly provenance.

### Five-minute power

Power integrals are split on five-minute boundaries using the existing sample timestamps and linear interpolation. The household counter apportions short deltas by elapsed time and marks intervals that span a boundary. Each retained quarter stores its channel energy and coverage totals together with the first two five-minute contributions. The final five minutes are their remainder. Export version 14 carries these optional subdivisions. The existing quarter inputs, day summaries and hardware polling cadence are preserved.

Effekthistorik publishes a point once the interval has elapsed and the history has been flushed. A series requires 300,000 ms of observed or recovered coverage. Version 16 records how much of each counter correction belongs to each five-minute interval. The chart marks intervals that include recovered energy. Older quarter-only corrections carry no five-minute timing. Closed historical quarters without subdivisions retain a single 15-minute point. The oldest subdivisions can expire first under the existing 4 MiB budget. The quarter totals remain available.

### State of charge and outdoor temperature

Export version 17 adds optional `minuteMeans` to each quarter. The `soc` and `evSoc` arrays each contain three consecutive five-minute bins (battery and DC vehicle percent). The `outdoorC` array contains one quarter-hour bin in °C, aligned with the household energy record. Each present bin stores the arithmetic `mean`, the number of distinct observed minutes (`count`) and the zero-based `lastMinute` within that bin. A complete bin has five or fifteen observations respectively. A missing source or null bin has no readings. Local restarts and backup restores reuse committed bins and ignore repeat observations in their last sampled minute. Older backups retain their original resolution. Under storage pressure the oldest optional detail can expire.
