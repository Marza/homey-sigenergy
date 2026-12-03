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
  function render(el, report) {
    const box = el('result');
    box.replaceChildren();
    function line(tag, txt) {
      const node = document.createElement(tag);
      node.textContent = txt;
      box.append(node);
    }
    if (!report.goal) {
      line('p', 'Inget aktivt laddmål.');
      return;
    }
    line('h4', 'Laddmål till ' + report.goal.departure.replace('T', ' '));
    const p = report.plan;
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
        ' kW · session ' +
        num.format(p.sessionKWh) +
        ' kWh' +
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
    function request(method, body) {
      if (method === 'GET' && busy) return;
      const n = ++seq;
      busy = method === 'POST';
      el('save').disabled = el('cancel').disabled = busy;
      Homey.api(method, '/plan/evdc', body, (error, r) => {
        if (n !== seq) return;
        busy = false;
        el('save').disabled = el('cancel').disabled = false;
        if (error || !r || !Object.hasOwn(r, 'goal')) {
          el('message').textContent =
            error?.message || String(error || 'Laddplanen kunde inte hämtas.');
          return;
        }
        if (!initialized && !edited && r.goal) {
          for (const k of ['mode', 'target', 'capacity', 'departure', 'maxKW', 'phases'])
            el(k).value = r.goal[k] ?? '';
          el('efficiency').value = r.goal.efficiency * 100;
          mode();
        }
        initialized = true;
        el('cancel').hidden = !r.goal;
        render(el, r);
        if (method === 'POST')
          el('message').textContent = r.goal ? 'Nytt laddmål sparat.' : 'Laddplanen avslutad.';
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
