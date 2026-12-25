# Telge demand-tariff reference

Checked against Telge Elnät's public pages on **25 December 2026**. The app does not fetch prices or change saved settings automatically.

## Published rules for a 25 A fuse subscription

Telge's household category **Säkring 16 A–63 A** covers this example. The separate apartment tariff does not apply. The dates below refer to the consumption month in Stockholm, regardless of when the bill arrives.

| Published reference months | Saved household price incl. VAT (SEK/kW) | Model price excl. VAT (SEK/kW) | Evidence |
| --- | ---: | ---: | --- |
| November–December 2026 | [125.10](https://www.telge.se/elnat/priser-abonnemang/elnatspriser/) | [100.10](https://www.telge.se/foretag/elnat/priser-abonnemang/elnatspriser/) | Effective 1 November. Only the November net line has been compared with an invoice. |
| January–March and November–December 2027 | [128.50](https://www.telge.se/elnat/priser-abonnemang/elnatspriser-2027/) | [102.80](https://www.telge.se/foretag/elnat/priser-abonnemang/elnatspriser-2027/) | Effective 1 January. The published net price for the same fuse class matches 128.50 / 1.25. No 2027 household invoice has been checked. |

The net price links point to Telge's business tables for comparison. The household table sets the saved rate. In 2026, 100.10 × 1.25 gives 125.125, so deriving the net rate from the displayed household price would change historical results. The 2027 household table also lists a fixed fee of 7,466 SEK/year for 25 A and a transfer fee of 7.50 öre/kWh, both including VAT. The widget estimates only the demand charge.

[Telge's calculation rules](https://www.telge.se/elnat/priser-abonnemang/effektavgiften/) and [Swedish public holidays](https://www.riksdagen.se/sv/dokument-och-lagar/dokument/svensk-forfattningssamling/lag-1989253-om-allmanna-helgdagar_sfs-1989-253/) give the following profile.

| Parameter | Published rule / configuration |
| --- | --- |
| Season | November–March: `months: [11,12,1,2,3]` |
| Window | Weekdays 07:00–20:00 Stockholm time; `start: "07:00"`, `end: "20:00"`, `weekdays: [1,2,3,4,5]` |
| Exclusions | Public holidays, Christmas Eve and New Year's Eve; select `calendar: "se-telge"` |
| Demand interval | Mean power for each clock hour, not its instantaneous maximum |
| Peak selection | Mean of the month's five highest eligible hourly values, at most one per day; `peakCount: 5`, `distinctDays: true` |

## Scheduling a price change in Homey

Under **Effektavgift**, enter the new VAT-inclusive **Effektpris**, the first consumption month in **Nytt pris gäller från**, and optionally **Telges effektpris exkl. moms**. Save the tariff. For example, with 125.10 already saved, enter **128.50**, **2027-01** and **102.80**. December keeps its original price. You can schedule the change in advance.

Each price stays in effect until the next dated change, including across calendar years. For a later change, enter the new prices and start month in the same fields. Check your agreement each year. Continuing the last saved rate is an assumption about your contract. There is no automatic price feed. The settings list shows the saved periods and the status shows the current price. Saving again with both optional fields blank preserves the schedule. To correct a current or future entry, supply the same start month and both prices again.

The original `demandTariff.rateSekPerKw` applies before the first entry in `ratePeriods`. A new Telge setup with no previous tariff starts in the selected month (defaulting to the current Stockholm month) with zero as the earlier base rate. Each entry contains `from` (YYYY-MM), `rateSekPerKw` and optionally `rateExVat`. Only prices are versioned here. The peak selection rules and calendar must stay the same for historical comparisons.

Both Tibber and local estimates use the unrounded mean times the gross rate for the consumption month. The widget checks that month's tariff key and applies the invoice model only for the exact winter profile. The net price affects display only. Other profiles retain ordinary saved-rate estimates. Publishing a separate cost contract captures the effective gross price on its start date. Existing published versions are unchanged.

The November–December 2026 model keeps its original 100.10 net price for the exact 125.10 profile. The old 125.10 profile carried into 2027 without a new entry shows a price reminder. The known 128.50 profile uses 102.80 by default. For other dated prices, omitting the net price gives a labelled estimate obtained by dividing the gross price by 1.25 and rounding to öre. An explicit net price takes precedence from 2027 onward. Unknown undated prices retain the ordinary calculation.

## Provisional invoice rounding

For each source independently, the widget rounds the mean to the nearest watt, multiplies by the applicable net rate, rounds the net line to öre, applies 25% VAT and rounds to öre again. Half units round up in the model. The two-decimal headline mean is for display only. Expand the details to see the three-decimal basis and the net line. With fewer than five days, the model uses the available peaks and shows the count.

November 2026 also fits truncation to whole watts. The invoice groups VAT across charges, so the rounding of VAT on an individual line remains unverified. A useful next comparison is a month where rounding and truncation predict different net lines. For example, a **synthetic** mean of 4.2348 kW at the 2027 rate gives 435.36 SEK net and 544.20 SEK including VAT when rounded to 4.235 kW. Truncating to 4.234 kW gives 435.26 SEK net. The regression tests pin the model, while Telge's internal measurement precision and rounding order remain uncertain.

The holiday calendar includes the statutory Swedish holidays and the two explicitly named Telge eves. It does not assume that all holiday eves are holidays. Generic configurations remain available without holiday exclusions.

## Measurement and coverage limitations

The public description establishes the clock-hour average but does not settle the exact import/export settlement treatment for a site with generation and storage. Current history records a **signed net grid-energy integral** from inverter polling. The estimator sums the four quarters, then clamps a negative hourly sum to zero. Export within a quarter or hour can offset import in that representation. It cannot reconstruct separate gross-import and gross-export meter channels. This approximation is not validated against Telge's settlement meter or a bill.

Each accepted quarter must be aligned and have at least 14 minutes of coverage. Four quarters are required per hour; this tolerance does not certify a perfectly observed hour. Missing quarters, duplicates, absent hours and open/future hours cannot silently become complete observed hours. All estimates stay provisional even when the coverage counter says `complete`: that flag describes this app's accepted input coverage, not tariff or meter verification.

The current month will normally have remaining hours. Installation partway through a month also leaves missing elapsed hours. The widget exposes both. Historical replay concerns the observed input hours only, shares their coverage, and cannot establish a complete-month saving from a partial sample. No hardware writes are enabled.

## Reproducible synthetic reference

`test/tariff-calendar.test.js` deliberately uses generated observations, **not a customer's meter export**:

- January 1, 2026 at 10:00 Stockholm: 99 kW; excluded as a holiday.
- January 7 at 10:00: 4 kW; at 11:00: 8 kW; only that day's 8 kW qualifies for distinct-day selection.
- January 8 at 10:00: 6 kW.
- With an explicitly synthetic two-peak configuration: mean `(8 + 6) / 2 = 7 kW`; fee `7 × 125.10 = 875.70 SEK`.

This also expects 260 eligible hours in January 2026 (20 eligible weekdays × 13 hours). Separate tests cover spring/autumn DST, month boundaries, Easter holidays, incomplete and duplicate hours, configuration round trips and baseline/replay coverage. These validate the implementation's rules, not billing accuracy.

## Remaining acceptance work for issue #7

Keep [issue #7](https://github.com/Marza/homey-sigenergy/issues/7) open until a sanitized reference month from the settlement meter and invoice has been compared. Record the applicable tariff period and VAT basis, eligible hourly values, selected five daily maxima, their mean and demand fee; document differences from the inverter integrals and the import/export settlement rule. Do not publish tokens, customer numbers or identifiable household time series in the public repository. Use synthetic fixtures for public regression tests unless publication of a sanitized dataset is explicitly authorized.
