import { CURRENT_KEY } from "../constants.ts";

export const getUpdateReceiptKey = (botId: number, updateId: number) =>
  [`${CURRENT_KEY}-telegram-updates`, botId, updateId] as const;
