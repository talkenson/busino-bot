import { DateTime } from "luxon";

export const getDaysBetween = (current: DateTime, last: DateTime) => {
  return Math.floor(current.diff(last, "days").days);
};

export const getDateFromMillis = (millis: number) => {
  return DateTime.fromMillis(millis).setZone("UTC+7");
};
