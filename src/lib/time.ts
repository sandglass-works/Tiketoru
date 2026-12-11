const calendar = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** DB に保存する瞬間。暦日が必要な境界でだけ日本時間に直す。 */
export function now(): Date {
  return new Date();
}

export function jstDay(instant: Date): string {
  return calendar.format(instant);
}
