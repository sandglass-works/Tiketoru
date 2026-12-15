import { now } from "../lib/time.ts";
import { useEffect, useState } from "react";
const money = new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" });
export const yen = (value: number) => money.format(value);
const dateTime = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Tokyo" });
export const formatDateTime = (value: string) => dateTime.format(new Date(value));
export function useRemaining(expiresAt: string) {
  const [time, setTime] = useState(() => now().getTime());
  useEffect(() => {
    const timer = setInterval(() => setTime(now().getTime()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - time) / 1000));
  return {
    expired: seconds === 0,
    label: Math.floor(seconds / 60) + "分" + String(seconds % 60).padStart(2, "0") + "秒",
  };
}
