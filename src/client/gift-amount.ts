export function parseDollars(value: string) {
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(value)) return 0;
  const [whole, fraction = ''] = value.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return cents <= 10_000_000 ? cents : 0;
}
