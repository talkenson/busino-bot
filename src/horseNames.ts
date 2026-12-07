import { DateTime } from "luxon";
import { kv } from "./kv.ts";
import { getHorseKey } from "./kvKeyParts.ts";

export const HORSE_COUNT = 4;
export type HorseNickname = { name: string; expiresAt: number };

export const getHorseNicknameKey = (canonicalChatId: number, horseId: number) =>
  [...getHorseKey(canonicalChatId, "nickname"), horseId] as const;

export const readHorseNames = async (
  canonicalChatId: number,
  now = DateTime.now().toMillis(),
) => {
  const keys = Array.from({ length: HORSE_COUNT }, (_, horseId) =>
    getHorseNicknameKey(canonicalChatId, horseId)
  );
  const checks = await kv.getMany<HorseNickname[]>(keys);
  const names = checks.map(({ value }) => value && value.expiresAt > now ? value.name : "");
  return { horseNames: names.some(Boolean) ? names : undefined, checks };
};

export const horseLabel = (horseId: number, horseNames?: string[]) =>
  `лошадь ${horseId + 1}${horseNames?.[horseId] ? ` «${horseNames[horseId]}»` : ""}`;

export const escapeHorseLabel = (label: string) =>
  label.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
