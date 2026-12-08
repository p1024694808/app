/**
 * Shanghai OnStar / Custom Upstream China Adapter
 *
 * 说明：上汽通用中国区安吉星（OnStar China）与北美 GM OnStar 接口完全独立，
 * 官方未对外公开个人开发者 API。本适配器提供标准中转契约，
 * 如你有合法授权的自建上游服务（或 OBD 车联网网关），在环境变量中配置：
 *   UPSTREAM_BASE_URL=https://your-authorized-onstar-proxy.example.com
 *   UPSTREAM_API_KEY=your_key
 * 即可直接转发，无需修改 iOS App 任何代码。
 */
class OnStarChinaDriver {
  getBaseUrl() {
    const base = (process.env.UPSTREAM_BASE_URL || '').trim().replace(/\/+$/, '');
    if (!base) {
      throw new Error(
        '中国区安吉星未配置上游中转服务（环境变量 UPSTREAM_BASE_URL 为空）。请先接入你的合法上游车控服务，或切换至 demo 演示中转模式体验完整闭环。'
      );
    }
    return base;
  }

  headers(extra = {}) {
    return {
      'Content-Type': 'application/json',
      ...(process.env.UPSTREAM_API_KEY ? { 'X-API-Key': process.env.UPSTREAM_API_KEY } : {}),
      ...extra,
    };
  }

  async login(payload) {
    const resp = await fetch(`${this.getBaseUrl()}/login`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) throw new Error(data.message || `上游登录失败 HTTP ${resp.status}`);
    if (typeof data.upstreamToken !== 'string' || !data.upstreamToken.trim() ||
        typeof data.vin !== 'string' || !/^[A-HJ-NPR-Z0-9]{17}$/i.test(data.vin)) {
      throw new Error('上游登录未返回有效授权会话和绑定车辆');
    }
    data.vin = data.vin.toUpperCase();
    return data;
  }

  async getTelemetry({ vin, upstreamToken }) {
    const resp = await fetch(`${this.getBaseUrl()}/telemetry?vin=${encodeURIComponent(vin)}`, {
      headers: this.headers(upstreamToken ? { Authorization: `Bearer ${upstreamToken}` } : {}),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.message || `上游获取车况失败 HTTP ${resp.status}`);
    return data;
  }

  async sendCommand({ vin, action, pin, upstreamToken }) {
    const resp = await fetch(`${this.getBaseUrl()}/command`, {
      method: 'POST',
      headers: this.headers(upstreamToken ? { Authorization: `Bearer ${upstreamToken}` } : {}),
      body: JSON.stringify({ vin, action, pin }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) throw new Error(data.message || `上游指令失败 HTTP ${resp.status}`);
    if (action === 'start') {
      if (resp.status === 202 || data.status === 'pending' || data.commandResponse?.status === 'inProgress') {
        return { ok: true, action, status: 'pending', message: '启动请求已受理，车辆尚未确认启动' };
      }
      if (data.ok !== true || data.telemetry?.engineOn !== true) {
        return { ok: true, action, status: 'unknown', message: '未收到车辆启动确认，请先查看车况' };
      }
      return { ok: true, action, status: 'succeeded', message: '车辆已确认启动', telemetry: data.telemetry };
    }
    return {
      ok: true,
      driver: 'onstar_china',
      action,
      message: data.message || `上游指令 ${action} 已返回成功`,
      telemetry: data.telemetry || {},
    };
  }
}

module.exports = new OnStarChinaDriver();
