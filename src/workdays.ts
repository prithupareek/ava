import { dayPlus } from "./todo";

/** Working days, for deciding when it is fair to follow up: Monday to Friday, without the holidays most offices in the US close for. */
const nth = (year: number, month: number, weekday: number, n: number) => {
  const first = new Date(Date.UTC(year, month - 1, 1, 12)).getUTCDay();
  return `${year}-${String(month).padStart(2, "0")}-${String(1 + ((weekday - first + 7) % 7) + (n - 1) * 7).padStart(2, "0")}`;
};
const lastMonday = (year: number, month: number) => [5, 4].map((n) => nth(year, month, 1, n)).find((d) => d.slice(5, 7) === String(month).padStart(2, "0") && Number(d.slice(8)) <= 31)!;
export function holidays(year: number): Set<string> {
  const thanksgiving = nth(year, 11, 4, 4);
  return new Set([`${year}-01-01`, nth(year, 1, 1, 3), nth(year, 2, 1, 3), lastMonday(year, 5), `${year}-06-19`, `${year}-07-04`, nth(year, 9, 1, 1), thanksgiving, dayPlus(thanksgiving, 1), `${year}-12-24`, `${year}-12-25`]);
}
export function isWorkday(day: string): boolean {
  const w = new Date(`${day}T12:00:00Z`).getUTCDay();
  return w !== 0 && w !== 6 && !holidays(Number(day.slice(0, 4))).has(day);
}
/** The day itself when it is a working day, else the next one. */
export function workdayFrom(day: string): string {
  while (!isWorkday(day)) day = dayPlus(day, 1);
  return day;
}
/** So many full working days after a day. */
export function workdaysAfter(day: string, n: number): string {
  for (; n > 0; n--) day = workdayFrom(dayPlus(day, 1));
  return day;
}
