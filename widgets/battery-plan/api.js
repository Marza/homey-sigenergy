'use strict';
module.exports = {
  getPlan({ homey }) {
    const report = homey.app.getLatestBatteryPlan();
    if (!report.vehiclePlan) return report;
    const battery = { ...report };
    delete battery.vehiclePlan;
    return battery;
  },
};
