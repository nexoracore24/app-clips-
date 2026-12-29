/** Instante UTC de una hora local en la zona del artista, `addDays` después de `date` (YYYY-MM-DD). Tiene en cuenta el cambio de hora. */
export function zonedTime(date: string, addDays: number, hour: number, tz: string): Date {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d + addDays, hour);
  const offset = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(t).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
  };
  return new Date(wall - offset(wall - offset(wall)));
}
