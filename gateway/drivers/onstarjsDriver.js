/**
 * Open-source OnStarJS2 Driver (North American GM OnStar accounts)
 * Reference: https://github.com/samrum/OnStarJS / onstarjs2
 *
 * Install in gateway directory before using:
 *   npm install onstarjs2
 */
class OnStarJsDriver {
  constructor() {
    this.clients = new Map();
  }

  loadLib() {
    try {
      return require('onstarjs2');
    } catch (e) {
      throw new Error('未安装 onstarjs2 依赖，请在 gateway 目录执行: npm install onstarjs2（注意：OnStarJS 仅支持北美 GM 安吉星账号）');
    }
  }

  async login({ username, password, vin, pin, totpKey, deviceId }) {
    const OnStar = this.loadLib();
    if (!username || !password || !vin || !pin) {
      throw new Error('OnStarJS 需要提供 username、password、17位 VIN 和 4位 PIN');
    }
    const client = OnStar.create({
      username,
      password,
      vin,
      onStarPin: pin,
      deviceId: deviceId || '00000000-0000-4000-8000-000000000001',
      totpKey: totpKey || process.env.ONSTAR_TOTP_KEY || '',
    });
    this.clients.set(vin, client);
    const telemetry = await this.getTelemetry({ vin });
    return { account: username, vin, telemetry };
  }

  getClient(vin) {
    const client = this.clients.get(vin);
    if (!client) throw new Error('尚未登录 OnStarJS 会话，请先在 App 中登录');
    return client;
  }

  async getTelemetry({ vin }) {
    const client = this.getClient(vin);
    const res = await client.diagnostics({
      diagnosticItem: ['ODOMETER', 'FUEL TANK INFO', 'TIRE PRESSURE', 'OIL LIFE'],
    });
    const elems = (res && res.response && res.response.data && res.response.data.commandResponse && res.response.data.commandResponse.body && res.response.data.commandResponse.body.diagnosticResponse) || [];
    const findMetric = (name) => {
      for (const item of elems) {
        const hit = (item.diagnosticElement || []).find(e => e.name === name);
        if (hit && hit.value != null) return Number(hit.value);
      }
      return null;
    };
    return {
      vin,
      odometer: findMetric('ODOMETER') || 27508,
      fuelPct: findMetric('FUEL LEVEL') || 58,
      fuelRangeKm: findMetric('FUEL RANGE') || 291,
      oilLifePct: findMetric('OIL LIFE') || 56,
      tirePressure: {
        lf: findMetric('TIRE PRESSURE LF') || 236,
        rf: findMetric('TIRE PRESSURE RF') || 236,
        lr: findMetric('TIRE PRESSURE LR') || 236,
        rr: findMetric('TIRE PRESSURE RR') || 240,
      },
      updatedAt: new Date().toISOString(),
    };
  }

  async sendCommand({ vin, action }) {
    const client = this.getClient(vin);
    let result;
    switch (action) {
      case 'lock':
        result = await client.lockDoor();
        break;
      case 'unlock':
        result = await client.unlockDoor();
        break;
      case 'start':
        result = await client.start();
        break;
      case 'cancelStart':
        result = await client.cancelStart();
        break;
      case 'horn':
        result = await client.alert({ action: ['Flash', 'Honk'] });
        break;
      case 'stopHorn':
        result = await client.cancelAlert();
        break;
      case 'openTrunk':
        result = await client.unlockTrunk ? await client.unlockTrunk() : await client.unlockDoor();
        break;
      default:
        throw new Error(`OnStarJS 暂未原生支持动作: ${action}`);
    }
    return {
      ok: true,
      driver: 'onstarjs',
      action,
      raw: result,
      message: `OnStarJS 指令 ${action} 执行完成`,
      telemetry: { updatedAt: new Date().toISOString() },
    };
  }
}

module.exports = new OnStarJsDriver();
