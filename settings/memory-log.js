'use strict';

globalThis.MemoryLogView = (() => {
  const timestamp = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    dateStyle: 'short',
    timeStyle: 'medium',
  });
  const number = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1 });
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
  };
  const phases = { start: 'start', done: 'klar', error: 'fel', cancel: 'avbruten' };
  function label(row) {
    const [task, phase] = row[1].split('-');
    const title = labels[task] ?? [work[task], phases[phase]].join(' · ');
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
      const rows = run[series.value];
      const target = el('Table');
      target.replaceChildren();
      if (!rows.length) {
        target.textContent = 'Inga mätningar för detta urval.';
        return;
      }
      const table = document.createElement('table');
      table.setAttribute('aria-label', series.selectedOptions[0].textContent + ' i MiB');
      const header = table.createTHead().insertRow();
      for (const name of [
        'Tid',
        'Händelse',
        'RSS',
        'Använd heap',
        'Total heap',
        'Externt',
        'Buffertar',
        'Max-RSS sedan start',
      ]) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        cell.textContent = name;
        header.append(cell);
      }
      const body = table.createTBody();
      for (const row of rows.slice().reverse()) {
        const tr = body.insertRow();
        for (const value of [
          timestamp.format(row[0]),
          label(row),
          ...[...row.slice(2, 7), row[9]].map((kib) =>
            !Number.isFinite(kib) ? '–' : number.format(kib / 1024),
          ),
        ])
          tr.insertCell().textContent = value;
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
