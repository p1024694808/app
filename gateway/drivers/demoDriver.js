// Built-in realistic OnStar cloud relay simulator (verifies full login -> command -> receipt -> 3D linkage loop)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class DemoDriver {
  constructor() {
    this.vehicles = new Map();
  }

  getOrCreateVehicle(vin) {
    const key = String(vin || 'LSGKE54H0NW000001').toUpperCase();
    if (!this.vehicles.has(key)) {
      this.vehicles.set(key, {
        vin: key,
        modelName: '全新一代君越 · 艾维亚',
        odometer: 27508,
        fuelPct: 58,
        fuelRangeKm: 291,
        oilLifePct: 56,
        avgConsumption: 12.6,
        tirePressure: { lf: 236, rf: 236, lr: 236, rr: 240 },
        locked: true,
        engineOn: false,
        windowsOpen: false,
        sunroofOpen: false,
        trunkOpen: false,
        hornActive: false,
        updatedAt: new Date().toISOString(),
      });
    }
    return this.vehicles.get(key);
  }

  async login({ username, password, vin, pin }) {
    await sleep(450);
    if (!username || !password) {
      throw new Error('请输入安吉星账号与密码');
    }
    const telemetry = this.getOrCreateVehicle(vin);
    return {
      account: username,
      vin: telemetry.vin,
      pinConfigured: Boolean(pin),
      telemetry,
    };
  }

  async getTelemetry({ vin }) {
    await sleep(350);
    const v = this.getOrCreateVehicle(vin);
    v.updatedAt = new Date().toISOString();
    return { ...v };
  }

  async sendCommand({ vin, action }) {
    // Simulate real cellular TCU round-trip latency (900ms)
    await sleep(900);
    const v = this.getOrCreateVehicle(vin);
    const commandId = `CMD_${Date.now()}`;

    switch (action) {
      case 'unlock':
      case 'toggleLock':
        v.locked = action === 'toggleLock' ? !v.locked : false;
        break;
      case 'lock':
        v.locked = true;
        break;
      case 'start':
        v.engineOn = true;
        break;
      case 'cancelStart':
        v.engineOn = false;
        break;
      case 'toggleStart':
        v.engineOn = !v.engineOn;
        break;
      case 'openWindows':
        v.windowsOpen = true;
        break;
      case 'closeWindows':
        v.windowsOpen = false;
        break;
      case 'toggleWindows':
        v.windowsOpen = !v.windowsOpen;
        break;
      case 'sunroof':
        v.sunroofOpen = !v.sunroofOpen;
        break;
      case 'openTrunk':
        v.trunkOpen = true;
        break;
      case 'closeTrunk':
        v.trunkOpen = false;
        break;
      case 'toggleTrunk':
        v.trunkOpen = !v.trunkOpen;
        break;
      case 'horn':
        v.hornActive = true;
        break;
      case 'stopHorn':
        v.hornActive = false;
        break;
      case 'toggleHorn':
        v.hornActive = !v.hornActive;
        break;
      default:
        break;
    }

    v.updatedAt = new Date().toISOString();
    return {
      ok: true,
      commandId,
      driver: 'demo',
      action,
      message: `中转模拟执行成功（回执 ${commandId}）`,
      telemetry: { ...v },
    };
  }
}

module.exports = new DemoDriver();
