(function (root) {
  'use strict';
  const num = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 });
  const time = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  });
  const reasons = {
    expired: 'Avresetiden har passerat.',
    session: 'Laddsessionen har ändrats. Spara ett nytt mål för den anslutna bilen.',
    vehicle: 'Inväntar en ansluten bil som är redo för laddplanering.',
    telemetry: 'Inväntar aktuella mätvärden från EVDC.',
    grid: 'Inväntar bekräftad nätdrift.',
    limits: 'Spara importgräns och huvudsäkring ovan.',
    phase: 'Inväntar aktuell ström för alla tre nätfaser.',
  };
  function weeklyEditor(el, save) {
    const days = {
      mon: 'Måndag',
      tue: 'Tisdag',
      wed: 'Onsdag',
      thu: 'Torsdag',
      fri: 'Fredag',
      sat: 'Lördag',
      sun: 'Söndag',
    };
    let dirty = false;
    const field = (d, k) => el('week-' + d + '-' + k);
    for (const [d, name] of Object.entries(days)) {
      const row = document.createElement('div');
      row.className = 'evdc-day';
      row.innerHTML = `<label class="hy-nostyle"><input id="evdc-week-${d}-enabled" class="hy-nostyle" type="checkbox">${name}</label>
      <label class="hy-nostyle">Avresa<input aria-label="${name} avresetid" id="evdc-week-${d}-time" class="hy-nostyle" type="time" required></label>
      <label class="hy-nostyle">Mål (%)<input aria-label="${name} laddnivå i procent" id="evdc-week-${d}-soc" class="hy-nostyle" type="number" min="0" max="100" step="any" required></label>`;
      el('week-days').append(row);
    }
    const changed = () => {
      dirty = true;
      el('week-message').textContent = 'Osparade ändringar i veckoschemat.';
    };
    el('week-form').oninput = changed;
    function copy(from, to) {
      for (const day of to) {
        field(day, 'enabled').checked = field(from, 'enabled').checked;
        for (const k of ['time', 'soc']) field(day, k).value = field(from, k).value;
      }
      changed();
    }
    el('copy-week').onclick = () => copy('mon', ['tue', 'wed', 'thu', 'fri']);
    el('copy-weekend').onclick = () => copy('sat', ['sun']);
    el('week-form').onsubmit = (e) => {
      e.preventDefault();
      const dailyTargets = Object.fromEntries(
        Object.keys(days).map((d) => [
          d,
          {
            enabled: field(d, 'enabled').checked,
            time: field(d, 'time').value,
            soc: field(d, 'soc').valueAsNumber,
          },
        ]),
      );
      save({
        dailyTargets,
        minimumSoc: el('week-minimum').valueAsNumber,
        minimumDeadline: el('week-min-time').value,
        usableBatteryKWh: el('week-capacity').valueAsNumber,
        maxChargingPowerKW: el('week-power').valueAsNumber,
        chargingEfficiency: el('week-efficiency').valueAsNumber / 100,
        phases: Number(el('week-phases').value),
      });
    };
    return (s, saved) => {
      if (saved) {
        dirty = false;
        el('week-message').textContent = 'Veckoschemat är sparat.';
      }
      el('week-fields').disabled = false;
      if (dirty) return;
      for (const d of Object.keys(days)) {
        const row = s?.dailyTargets?.[d];
        field(d, 'enabled').checked = row?.enabled ?? false;
        field(d, 'time').value = row?.time ?? (['sat', 'sun'].includes(d) ? '09:00' : '07:00');
        field(d, 'soc').value = row?.soc ?? 80;
      }
      el('week-capacity').value = s?.usableBatteryKWh ?? 75;
      el('week-power').value = s?.maxChargingPowerKW ?? 10;
      el('week-efficiency').value = Number(((s?.chargingEfficiency ?? 0.92) * 100).toFixed(10));
      el('week-minimum').value = s?.minimumSoc ?? 0;
      el('week-min-time').value = s?.minimumDeadline ?? '07:00';
      el('week-phases').value = s?.phases ?? 1;
      el('week-zone').textContent = s?.timezone ?? 'Europe/Stockholm';
    };
  }
  function render(el, report) {
    const box = el('result');
    box.replaceChildren();
    function line(tag, txt) {
      const node = document.createElement(tag);
      node.textContent = txt;
      box.append(node);
    }
    if (!report.goal) {
      line(
        'p',
        report.schedule ? 'Inget schemalagt laddmål inom 48 timmar.' : 'Inget aktivt laddmål.',
      );
      return;
    }
    const label =
      { weekly: 'Veckoschema', minimum: 'Daglig miniminivå', once: 'Engångsmål' }[
        report.goal.source
      ] ?? 'Engångsmål';
    line(
      'h4',
      label +
        ' · ' +
        num.format(report.goal.target) +
        (report.goal.mode === 'soc' ? ' %' : ' kWh') +
        ' till ' +
        report.goal.departure.replace('T', ' '),
    );
    const p = report.plan;
    if (Number.isFinite(p?.assumedStartSoc)) {
      let note =
        'Bilens laddnivå är okänd. Antagen startnivå: ' + num.format(p.assumedStartSoc) + ' %.';
      if (p.estimatedSoc !== p.assumedStartSoc)
        note += ' Beräknad nivå efter uppmätt energi: ' + num.format(p.estimatedSoc) + ' %.';
      line('p', note);
    }
    if (!p || p.reason) {
      line('p', reasons[p?.reason] ?? 'Inväntar nästa beräkning på Homey.');
      return;
    }
    line(
      'p',
      'Beräknad ' +
        time.format(report.calculatedAt) +
        '. Återstår ' +
        num.format(p.remaining) +
        ' kWh. Planerat ' +
        num.format(p.delivered) +
        ' kWh.',
    );
    line(
      'p',
      'EVDC nu ' +
        num.format(p.powerKW) +
        ' kW' +
        (Number.isFinite(p.sessionKWh) ? ' · session ' + num.format(p.sessionKWh) + ' kWh' : '') +
        (Number.isFinite(p.soc) ? ' · laddnivå ' + num.format(p.soc) + ' %' : ''),
    );
    if (p.shortfall > 0.00001)
      line('p', 'Saknas till laddmålet: ' + num.format(p.shortfall) + ' kWh.');
    if (p.unknownQuarters || p.phaseBlocked)
      line(
        'p',
        'Kvartar utan pris- eller prognosunderlag: ' +
          p.unknownQuarters +
          '. Kvartar med saknat fasunderlag eller fullt fasutrymme: ' +
          p.phaseBlocked +
          '.',
      );
    if (!p.delivered) return;
    for (const [name, cost] of [
      ['Laddplan', p.best],
      ['Direkt från nästa hela kvart', p.immediate],
    ])
      line(
        'p',
        name +
          ': ' +
          num.format(cost.totalSek) +
          ' kr (energi ' +
          num.format(cost.energySek) +
          ' kr, tillkommande effektavgift ' +
          num.format(cost.demandSek) +
          ' kr). Högsta nätimport ' +
          num.format(cost.peakKW) +
          ' kW.',
      );
    line(
      'p',
      'Beräknad skillnad för samma laddenergi: ' +
        num.format(p.immediate.totalSek - p.best.totalSek) +
        ' kr. Jämförelsen utgår från husets last före husbatteriets åtgärder. Effektavgiften är preliminär.',
    );
    const list = document.createElement('ul');
    for (const q of p.quarters.filter((q) => q.dcKWh > 1e-8)) {
      const item = document.createElement('li');
      item.textContent =
        time.format(q.t) +
        ' · ' +
        num.format(q.dcKWh * 4) +
        ' kW till bilen · ' +
        num.format(q.dcKWh) +
        ' kWh';
      list.append(item);
    }
    box.append(list);
  }
  function bind(Homey) {
    const el = (k) => document.getElementById('evdc-' + k),
      details = el('plan');
    let initialized = false,
      busy = false,
      seq = 0,
      edited = false;
    const mode = () => {
      const soc = el('mode').value === 'soc';
      el('capacity-label').hidden = !soc;
      el('capacity').disabled = !soc;
      el('capacity').required = soc;
      el('target').max = soc ? '100' : '500';
      el('target').min = soc ? '1' : '0.01';
      el('target-label').textContent = soc ? 'Önskad laddnivå (%)' : 'Energi från och med nu (kWh)';
    };
    let weekLoaded = false;
    const fillWeek = weeklyEditor(el, (schedule) => {
      if (!busy) request('POST', { schedule });
    });
    function request(method, body) {
      if (method === 'GET' && busy) return;
      const n = ++seq;
      busy = method === 'POST';
      el('save').disabled = el('cancel').disabled = busy;
      el('week-fields').disabled = busy || !weekLoaded;
      Homey.api(method, '/plan/evdc', body, (error, r) => {
        if (n !== seq) return;
        busy = false;
        el('save').disabled = el('cancel').disabled = false;
        el('week-fields').disabled = !weekLoaded;
        if (error || !r || !Object.hasOwn(r, 'goal')) {
          el(body?.schedule ? 'week-message' : 'message').textContent =
            error?.message || String(error || 'Laddplanen kunde inte hämtas.');
          return;
        }
        weekLoaded = true;
        fillWeek(r.schedule, !!body?.schedule);
        if (!initialized && !edited && r.goal && !['weekly', 'minimum'].includes(r.goal.source)) {
          for (const k of ['mode', 'target', 'capacity', 'departure', 'maxKW', 'phases'])
            el(k).value = r.goal[k] ?? '';
          el('efficiency').value = r.goal.efficiency * 100;
          mode();
        }
        initialized = true;
        el('cancel').hidden = !(r.hasOverride ?? !!r.goal);
        render(el, r);
        if (method === 'POST' && !body?.schedule)
          el('message').textContent = body.cancel
            ? 'Engångsmålet är borttaget.'
            : 'Engångsmål sparat.';
      });
    }
    details.addEventListener('toggle', () => {
      if (details.open) request('GET', null);
    });
    el('plan-form').oninput = () => {
      edited = true;
    };
    el('mode').onchange = mode;
    el('plan-form').onsubmit = (e) => {
      e.preventDefault();
      if (!busy)
        request('POST', {
          mode: el('mode').value,
          target: el('target').valueAsNumber,
          capacity: el('capacity').valueAsNumber,
          departure: el('departure').value,
          maxKW: el('maxKW').valueAsNumber,
          efficiency: el('efficiency').valueAsNumber / 100,
          phases: Number(el('phases').value),
        });
    };
    el('cancel').onclick = () => request('POST', { cancel: true });
    const timer = setInterval(() => {
      if (details.open && details.getClientRects().length && !document.hidden) request('GET', null);
    }, 60000);
    window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  }
  root.EvdcPlanView = { bind };
})(globalThis);
