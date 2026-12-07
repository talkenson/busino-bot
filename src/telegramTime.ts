import { DateTime } from "luxon";

const dayMs = 24 * 60 * 60 * 1000;
const fallbackZone = "Europe/Moscow";

export const formatTelegramTime = (timestamp: number, now = DateTime.now().toMillis()): string => {
  const unix = Math.ceil(timestamp / 1000);
  const fallback = DateTime.fromSeconds(unix, { zone: fallbackZone });
  if (Math.abs(timestamp - now) < dayMs) {
    const relative = fallback.toRelative({ base: DateTime.fromMillis(now, { zone: fallbackZone }), locale: "ru" });
    const clock = fallback.toFormat("HH:mm");
    return `<tg-time unix="${unix}" format="r">${relative}</tg-time> · <tg-time unix="${unix}" format="t">${clock}</tg-time>`;
  }
  return `<tg-time unix="${unix}" format="dt">${fallback.toFormat("dd.LL.yyyy 'в' HH:mm")} МСК</tg-time>`;
};
