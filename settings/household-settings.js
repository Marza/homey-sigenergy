(function (root) {
  'use strict';
  const KEY = 'householdImportLimits';
  function bind(Homey) {
    const field = (key) => document.getElementById('household-' + key);
    const limit = field('import-limit');
    const target = field('tariff-target');
    const reserve = field('tariff-reserve');
    const fuse = field('main-fuse');
    const button = field('save-limits');
    const status = field('limits-status');
    let edited = false;

    limit.oninput =
      target.oninput =
      reserve.oninput =
      fuse.oninput =
        () => {
          edited = true;
          status.textContent = 'Spara ändringarna.';
        };
    Homey.get(KEY, (error, value) => {
      if (edited) return;
      if (error) {
        status.textContent = 'Sparade importgränser kunde inte läsas.';
        return;
      }
      limit.value = value?.importLimitKW ?? '';
      target.value = value?.tariffTargetKW ?? target.defaultValue;
      reserve.value = value?.tariffReserveSoc ?? reserve.defaultValue;
      fuse.value = value?.mainFuseA ?? '';
    });
    button.onclick = () => {
      if (button.disabled) return;
      edited = true;
      const text = limit.value.trim().replace(',', '.');
      const importLimitKW = text ? Number(text) : null;
      const tariffTargetKW = Number(target.value.trim().replace(',', '.'));
      if (!Number.isFinite(tariffTargetKW) || tariffTargetKW <= 0 || tariffTargetKW > 1000) {
        status.textContent = 'Ange ett effektmål större än 0 och högst 1 000 kW.';
        return;
      }
      const mainFuseA = fuse.value ? Number(fuse.value) : null;
      const tariffReserveSoc = Number(reserve.value.trim().replace(',', '.'));
      if (
        !reserve.value.trim() ||
        !Number.isFinite(tariffReserveSoc) ||
        tariffReserveSoc < 0 ||
        tariffReserveSoc > 100
      ) {
        status.textContent = 'Ange en batterireserv mellan 0 och 100 %.';
        return;
      }
      if (
        (importLimitKW !== null &&
          (!Number.isFinite(importLimitKW) || importLimitKW <= 0 || importLimitKW > 1000)) ||
        !fuse.checkValidity()
      ) {
        status.textContent = 'Ange en positiv importgräns och huvudsäkring i hela ampere.';
        return;
      }

      button.disabled = limit.disabled = target.disabled = reserve.disabled = fuse.disabled = true;
      Homey.set(KEY, { importLimitKW, mainFuseA, tariffTargetKW, tariffReserveSoc }, (error) => {
        button.disabled =
          limit.disabled =
          target.disabled =
          reserve.disabled =
          fuse.disabled =
            false;
        status.textContent = error
          ? 'Importgränserna kunde inte sparas.'
          : 'Hushållets importgränser sparades.';
      });
    };
  }
  root.HouseholdSettings = { bind };
})(globalThis);
