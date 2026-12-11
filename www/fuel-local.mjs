export async function phoneRegion() {
  const {coords} = await new Promise((ok, fail) =>
    navigator.geolocation.getCurrentPosition(ok, fail, {maximumAge: 300000, timeout: 12000}));
  const {province, city} = await window.Capacitor.Plugins.MapNavigation.reverseGeocode({
    lat: coords.latitude, lon: coords.longitude
  });
  if (!province) throw Error('无法识别省份');
  return {province, city: city || province};
}

export function readQuote(html, province, grade) {
  const json = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  const list = JSON.parse(json).props.pageProps.baseData.oilPriceInfo.oilPrices;
  const item = list.find(row => row.provinceName && province.startsWith(row.provinceName));
  const price = Number(item?.['oilPrice' + grade]);
  const date = item?.dateTime;
  const age = Date.now() - Date.parse(date + 'T00:00:00+08:00');
  if (!(price > 0 && price < 100 && age >= 0 && age < 4 * 86400000)) throw Error('暂无近期报价');
  return {price, date};
}

export function estimateDays(rows, average, price) {
  let estimatedCost = 0;
  for (const row of rows) {
    if (!(row.distance > 0)) continue;
    if (row.economy == null && average > 0) {
      row.economy = average;
      row.economyEstimated = true;
    }
    if (row.cost == null && row.economy != null && price > 0) {
      row.cost = row.distance * row.economy * price / 100;
      row.costEstimated = true;
      estimatedCost += row.cost;
    }
  }
  return estimatedCost;
}

// Only store dated provider observations and trip mileage, never modelled values.
export function fuelArchive(owner, items = []) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('buickFuelHistory', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('observations', {keyPath:['owner','key']});
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('observations', items.length ? 'readwrite' : 'readonly');
      const table = tx.objectStore('observations');
      for (const row of items) {
        if (row.date) table.put({owner, key: row.id ? 'trip:'+row.id : 'day:'+row.date, row});
      }
      const read = !items.length && table.getAll(IDBKeyRange.bound([owner], [owner, []]));
      tx.oncomplete = () => { db.close(); resolve(read ? read.result.map(record => record.row) : []); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
