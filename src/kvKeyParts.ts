import { DateTime } from "luxon";
import { CURRENT_KEY } from "../constants.ts";

export const getUserKey = (chatId: number, id: number) =>
  [CURRENT_KEY, chatId.toString(), id.toString()] as const;

export const getCodeKey = (id: string) =>
  [`${CURRENT_KEY}-code-treasure`, id] as const;

/** Horses: bet/result per chat and date. */
export const createHorsesKey = (
  chatId: number,
  intentType: string,
  currentDate: DateTime,
) =>
  [
    `${CURRENT_KEY}-intent-horse`,
    chatId.toString(),
    intentType,
    currentDate.toFormat("MM-dd-yyyy"),
  ] as const;

export const getCasinoHorseRevenueKey = (chatId: number) =>
  [`${CURRENT_KEY}-intent-horse`, chatId.toString(), "revenue"] as const;
