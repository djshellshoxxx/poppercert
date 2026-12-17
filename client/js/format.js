export function formatUnits(value, decimals, maxFrac = 2) {
  const neg = value < 0n;
  const v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, '0').slice(0, maxFrac).replace(/0+$/, '');
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + w + (frac ? '.' + frac : '');
}

export const shortAddr = (a) => a.slice(0, 6) + '…' + a.slice(-4);

export function formatTime(ts) {
  return ts ? new Date(ts * 1000).toISOString().replace('.000Z', 'Z') : '-';
}

/** Parse `#/bond/<id>` deep links used by badges. */
export function parseHash(hash) {
  const m = /^#\/bond\/(\d{1,12})$/.exec(hash);
  return m ? { bond: Number(m[1]) } : {};
}
