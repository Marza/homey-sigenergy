# Battery power in Energy overview

The battery tile uses the paired plant’s most recent snapshot. Positive net power means charging (`Laddar`), negative means discharging (`Urladdar`), and a measured zero displays `Vila 0 kW`. The driver polls power every ten seconds by default and samples battery SoC once per minute.

The open widget refreshes every 30 seconds. Missing or invalid power and SoC values show a dash independently. A stale, failed or unavailable plant clears the battery readings. Displaying the widget reuses the app’s readings without adding Modbus calls or history writes.
