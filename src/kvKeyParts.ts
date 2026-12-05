import { DateTime } from "luxon";
import { CURRENT_KEY } from "../constants.ts";

export const getUserKey = (chatId: number, id: number) =>
  [CURRENT_KEY, chatId.toString(), id.toString()] as const;

export const getCodeKey = (id: string) =>
  [`${CURRENT_KEY}-code-treasure`, id] as const;

export const getHorseKey = (chatId: number, part: string) =>
  [`${CURRENT_KEY}-intent-horse`, chatId.toString(), part] as const;

/** Legacy date-based keys for horses. */
export const createHorsesKey = (
  chatId: number,
  intentType: string,
  currentDate: DateTime,
) =>
  [
    ...getHorseKey(chatId, intentType),
    currentDate.toFormat("MM-dd-yyyy"),
  ] as const;

export const getCasinoHorseRevenueKey = (chatId: number) =>
  getHorseKey(chatId, "revenue");
