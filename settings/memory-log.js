'use strict';

globalThis.MemoryLogView = (() => {
  const timestamp = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    dateStyle: 'short',
    timeStyle: 'medium',
  });
  const number = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1 });
  const cpuMillis = (us) => (Number.isFinite(us) ? number.format(us / 1000) : '–');
  function tibberWriteRows(minutes) {
    const rows = [];
    for (const row of minutes.slice().reverse()) {
      const time = timestamp.format(row.at);
      const response = [
        row.responseUs,
        row.responseCacheWriteUs,
        row.responseJournalWriteUs,
        row.responseSyncWriteUs,
      ];
      if (response.some(Number.isFinite))
        rows.push([
          time,
          'Svar',
          ...response.map(cpuMillis),
          ...[row.requestedHours, row.receivedHours, row.changedHours, row.dayFileBytes].map((n) =>
            Number.isFinite(n) ? number.format(n) : '–',
          ),
        ]);
      if ([row.checkCacheWriteUs, row.checkSyncWriteUs].some(Number.isFinite)) {
        rows.push([
          time,
          'Kontroll',
          cpuMillis(row.checkUs),
          cpuMillis(row.checkCacheWriteUs),
          '–',
          cpuMillis(row.checkSyncWriteUs),
          '–',
          '–',
          '–',
          '–',
        ]);
      }
    }
    return rows;
  }
  const labels = {
    start: 'Appen startade',
    stop: 'Appen avslutades',
    memwarn: 'Minnesvarning',
    cpuwarn: 'CPU-varning',
  };
  const work = {
    history: 'Spara mäthistorik',
    plan: 'Batteriplan',
    house: 'Hushållsprognos',
    solar: 'Solprognos',
    'tibber-window': 'Tibbers historikindex',
    'grid-write': 'Spara näthistorik',
  };
  const phases = { start: 'start', done: 'klar', error: 'fel', cancel: 'avbruten' };
  function label(row) {
    const event = row[1];
    const split = event.lastIndexOf('-');
    const task = work[event.slice(0, split)];
    const title = labels[event] ?? (task ? task + ' · ' + phases[event.slice(split + 1)] : event);
    return Number.isInteger(row[7]) && Number.isInteger(row[8])
      ? title + ' (' + row[7] + '/' + row[8] + ')'
      : title;
  }
  function bind(Homey) {
    const el = (name) => document.getElementById('memoryLog' + name);
    const select = el('Run'),
      series = el('Series'),
      refresh = el('Refresh');
    let runs = [];
    function render() {
      const run = runs.find((item) => item.id === select.value);
      if (!run) return;
      const last = run.events.at(-1);
      el('Last').textContent = last
        ? 'Senast registrerat ' +
          timestamp.format(last[0]) +
          ' · ' +
          label(last) +
          ' · ' +
          (Number.isFinite(last[2])
            ? number.format(last[2] / 1024) + ' MiB RSS'
            : Number.isFinite(last[3])
              ? number.format(last[3] / 1024) + ' MiB använd heap · aktuellt RSS saknas'
              : 'aktuella minnesvärden saknas')
        : '';
      el('Warnings').textContent = run.warnings.length
        ? 'Senaste varning ' +
          timestamp.format(run.warnings.at(-1)[0]) +
          ' · ' +
          label(run.warnings.at(-1))
        : 'Ingen varning registrerad under körningen.';
      const cpu = series.value === 'cpuMinutes';
      const writes = series.value === 'tibberWrites';
      el('CpuHelp').hidden = !cpu;
      el('WriteHelp').hidden = !writes;
      const rows = writes
        ? tibberWriteRows(run.cpuMinutes ?? [])
        : (run[series.value] ?? []).slice().reverse();
      const target = el('Table');
      target.replaceChildren();
      if (!rows.length) {
        target.textContent = 'Inga mätningar för detta urval.';
        return;
      }
      const table = document.createElement('table');
      table.setAttribute('aria-label', series.selectedOptions[0].textContent);
      const header = table.createTHead().insertRow();
      const columns = writes
        ? [
            'Tid',
            'Moment',
            'Totalt (ms)',
            'Tibbercache',
            'Diagnostikjournal',
            'Synkstatus',
            'Begärda timmar',
            'Mottagna timmar',
            'Ändrade timmar',
            'Dygnsfiler (byte)',
          ]
        : cpu
          ? [
              'Tid',
              'Historik (ms CPU)',
              'Batteriplan (ms CPU)',
              'Tibberkontroll (ms CPU)',
              'Tibbersvar (ms CPU)',
              'Svarstid (ms)',
              'Schemakontroller',
              'Manuella kontroller',
              'Hämtningar',
              'CPU-varningar',
              'Begärda Tibbertimmar',
            ]
          : [
              'Tid',
              'Händelse',
              'RSS',
              'Använd heap',
              'Total heap',
              'Externt',
              'Buffertar',
              'Max-RSS sedan start (MiB)',
            ];
      for (const name of columns) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        cell.textContent = name;
        header.append(cell);
      }
      const body = table.createTBody();
      for (const row of rows) {
        const tr = body.insertRow();
        const values = writes
          ? row
          : cpu
            ? [
                timestamp.format(row.at),
                ...[row.historyUs, row.planUs, row.checkUs, row.responseUs].map(cpuMillis),
                row.waitMs ?? '–',
                row.timerChecks ?? 0,
                row.manualChecks ?? 0,
                row.fetches ?? 0,
                row.warnings ?? 0,
                row.requestedHours ?? '–',
              ]
            : [
                timestamp.format(row[0]),
                label(row),
                ...[...row.slice(2, 7), row[9]].map((kib) =>
                  !Number.isFinite(kib) ? '–' : number.format(kib / 1024),
                ),
              ];
        for (const value of values) tr.insertCell().textContent = value;
      }
      target.append(table);
    }
    function load() {
      if (refresh.disabled) return;
      refresh.disabled = true;
      el('Status').textContent = 'Hämtar minneslogg…';
      Homey.api('GET', '/diagnostics/memory', null, (error, report) => {
        refresh.disabled = false;
        if (error || !report?.runs?.length) {
          el('Content').hidden = true;
          el('Status').textContent = 'Kunde inte hämta minnesloggen.';
          return;
        }
        runs = report.runs;
        const previous = select.value;
        select.replaceChildren();
        for (const [i, run] of runs.entries()) {
          const state =
            i === 0 ? 'Pågående' : run.stopped ? 'Registrerat avslut' : 'Avslutsmarkering saknas';
          select.add(
            new Option(timestamp.format(run.start) + ' · ' + state + ' · v' + run.version, run.id),
          );
        }
        select.value =
          runs.find((run) => run.id === previous)?.id ??
          (runs[1] && !runs[1].stopped ? runs[1].id : runs[0].id);
        el('Content').hidden = false;
        el('Status').textContent = report.writeFailed
          ? 'Senaste sparandet misslyckades. Nya värden kan saknas efter omstart.'
          : report.readFailed
            ? 'Tidigare körningar kunde inte läsas.'
            : '';
        render();
      });
    }
    el('Details').addEventListener('toggle', () => {
      if (el('Details').open) load();
    });
    refresh.addEventListener('click', load);
    select.addEventListener('change', render);
    series.addEventListener('change', render);
  }
  return { bind };
})();
