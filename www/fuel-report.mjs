export function fuelNumber(value, minimum = 0) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum ? number : null;
}

export function fuelDate(value) {
  const match = String(value ?? '').match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:$|[^\d])/);
  if (!match) return '';
  const date = match.slice(1).join('-');
  const day = new Date(date + 'T00:00:00Z');
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === date ? date : '';
}

export function dailyFuelEntry(day) {
  if (!day) return null;
  const cost = fuelNumber(day.dayfuelCosts);
  const entry = {
    date: fuelDate(day.date),
    economy: fuelNumber(day.compFuelRatio, Number.MIN_VALUE),
    cost,
    liters: fuelNumber(day.dailyFuelConsumption),
    mileage: fuelNumber(day.dailyMileage),
    comparison: fuelNumber(day.dailyFuelRatioCompare, -Infinity),
    rank: fuelNumber(day.compRatioRank, 1),
    percentile: fuelNumber(day.beatPercentum),
  };
  if (entry.percentile > 100) entry.percentile = null;
  return Object.entries(entry).some(([key, value]) => key !== 'date' && value !== null) ? entry : null;
}

export function mergeDailyFuel(previous, entry) {
  if (!entry?.date) return previous;
  const rows = new Map(previous.map(row => [row.date, row]));
  const current = rows.get(entry.date) || {};
  rows.set(entry.date, { ...current, ...Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null)) });
  return [...rows.values()].sort((a, b) => b.date.localeCompare(a.date));
}

export function fuelTripsFromPage(page) {
  return (Array.isArray(page?.trips) ? page.trips : []).flatMap(group =>
    (Array.isArray(group?.list) ? group.list : []).map(trip => {
      const date = fuelDate(trip?.firstRecordTimstm) || fuelDate(trip?.formatFirstRecordTimstm) || fuelDate(group.date);
      const distance = fuelNumber(trip?.tripMileage);
      const id = trip?.tripID || (trip?.firstRecordTimstm && date
        ? [date, trip.firstRecordTimstm, trip.lastRecordTimstm, distance].join('/') : '');
      return { id, date, distance };
    })
  );
}

export function summarizeFuelPeriod(fuelDays, trips, cutoff = '') {
  const days = new Map();
  for (const fuelDay of fuelDays) {
    if (fuelDay.date >= cutoff) days.set(fuelDay.date, { ...fuelDay, distance: null, count: 0 });
  }
  for (const trip of trips) {
    if (!trip.date || trip.date < cutoff) continue;
    const day = days.get(trip.date) || { date: trip.date, distance: null, count: 0 };
    if (trip.distance != null) day.distance = (day.distance ?? 0) + trip.distance;
    day.count++;
    days.set(trip.date, day);
  }
  for (const day of days.values()) day.distance ??= day.mileage ?? null;
  const rows = [...days.values()].sort((a, b) => b.date.localeCompare(a.date));
  const total = key => rows.reduce((sum, row) => row[key] == null ? sum : (sum ?? 0) + row[key], null);
  return { rows, distance: total('distance'), cost: total('cost'), trips: total('count') ?? 0 };
}

export function latestDailyFuelEconomy(fuelDays) {
  if (!Array.isArray(fuelDays)) return null;
  const sorted = [...fuelDays]
    .filter(row => row && typeof row === 'object')
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  for (const row of sorted) {
    const direct = fuelNumber(row.economy, 1.5);
    if (direct != null && direct <= 40) return { economy: direct, date: row.date || '' };
    const liters = fuelNumber(row.liters, 0.05);
    const mileage = fuelNumber(row.mileage, 0.5);
    if (liters != null && mileage != null) {
      const derived = (liters / mileage) * 100;
      if (Number.isFinite(derived) && derived >= 1.5 && derived <= 40) {
        return { economy: Number(derived.toFixed(2)), date: row.date || '' };
      }
    }
  }
  return null;
}

export function estimateFallbackFuelRange({
  officialRangeKm = null,
  fuelAmountL = null,
  fuelPct = null,
  fuelCapacityL = null,
  dailyRows = [],
  lastTripEcon = null,
  avgConsumption = null,
} = {}) {
  let liters = fuelNumber(fuelAmountL, 0);
  const pct = fuelNumber(fuelPct, 0);
  if (liters == null) {
    const cap = fuelNumber(fuelCapacityL, 1);
    if (pct != null && cap != null && pct <= 100 && cap <= 200) {
      liters = (cap * pct) / 100;
    }
  }
  const hasSubstantialFuel = (pct != null && pct >= 5) || (liters != null && liters >= 2);
  const official = fuelNumber(officialRangeKm, 0);
  if (official != null && !(official === 0 && hasSubstantialFuel)) {
    return { rangeKm: Math.round(official), estimated: false, source: 'official', economy: null };
  }
  if (liters == null || liters <= 0) return null;

  const daily = latestDailyFuelEconomy(dailyRows);
  if (daily) {
    return {
      rangeKm: Math.round((liters / daily.economy) * 100),
      estimated: true,
      source: 'daily_report',
      economy: daily.economy,
      date: daily.date,
    };
  }
  const tripEcon = fuelNumber(lastTripEcon, 1.5);
  if (tripEcon != null && tripEcon <= 40) {
    return {
      rangeKm: Math.round((liters / tripEcon) * 100),
      estimated: true,
      source: 'last_trip',
      economy: tripEcon,
    };
  }
  const avgEcon = fuelNumber(avgConsumption, 1.5);
  if (avgEcon != null && avgEcon <= 40) {
    return {
      rangeKm: Math.round((liters / avgEcon) * 100),
      estimated: true,
      source: 'lifetime_avg',
      economy: avgEcon,
    };
  }
  return null;
}
