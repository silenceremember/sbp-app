const units = ["Б", "КБ", "МБ", "ГБ", "ТБ", "ПБ", "ЭБ"];
const integers = new Intl.NumberFormat("ru", { maximumFractionDigits: 0 });
const decimals = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });
const megabits = new Intl.NumberFormat("ru", { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false });

export function formatMbps(value: number) {
  return megabits.format(value) + " Mbps";
}

/** Match the byte counters and live rates, including at rounded unit boundaries. */
export function formatBytes(value: number) {
  let amount = Number.isFinite(value) ? Math.max(0, value) : 0;
  let unit = 0;
  while (Math.round(amount) >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit++;
  }
  const format = unit && amount < 100 ? decimals : integers;
  return format.format(amount) + " " + units[unit];
}
