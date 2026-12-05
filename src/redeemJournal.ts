import { CURRENT_KEY } from "../constants.ts";
import { kv } from "./kv.ts";
import { plural } from "./ruPlural.ts";

export type RedeemJournalEntry = {
  chatId: number;
  issuerId: number;
  redeemerId: number;
  issuedAt: number;
  redeemedAt: number;
};

const journalPrefix = [`${CURRENT_KEY}-redeem-journal`] as const;

export const getRedeemJournalKey = (redeemedAt: number, code: string) =>
  [...journalPrefix, redeemedAt, code] as const;

export const formatRedeemAnalytics = async (
  days: number,
  chatId?: number,
): Promise<string> => {
  const now = Date.now();
  const since = Math.max(0, now - days * 24 * 60 * 60 * 1000);
  const pairs = new Map<
    string,
    {
      chatId: number;
      firstId: number;
      secondId: number;
      firstToSecond: number;
      secondToFirst: number;
    }
  >();
  let successfulRedemptions = 0;

  const entries = kv.list<RedeemJournalEntry>({
    start: [...journalPrefix, since],
    end: [...journalPrefix, now + 1],
  });

  for await (const { value } of entries) {
    if (chatId !== undefined && value.chatId !== chatId) continue;

    successfulRedemptions++;
    const firstId = Math.min(value.issuerId, value.redeemerId);
    const secondId = Math.max(value.issuerId, value.redeemerId);
    const key = `${value.chatId}:${firstId}:${secondId}`;
    const pair = pairs.get(key) ?? {
      chatId: value.chatId,
      firstId,
      secondId,
      firstToSecond: 0,
      secondToFirst: 0,
    };

    if (value.issuerId === firstId) {
      pair.firstToSecond++;
    } else {
      pair.secondToFirst++;
    }
    pairs.set(key, pair);
  }

  const rankedPairs = [...pairs.values()].sort(
    (a, b) =>
      b.firstToSecond +
      b.secondToFirst -
      (a.firstToSecond + a.secondToFirst),
  );
  const shownPairs = rankedPairs.slice(0, 15);
  const filter = chatId === undefined ? "" : ` в группе ${chatId}`;
  const period = plural(days, ["день", "дня", "дней"], true);
  const total = plural(
    successfulRedemptions,
    ["успешная активация", "успешные активации", "успешных активаций"],
    true,
  );
  const lines = [
    `За ${period}${filter} — ${total}`,
    "",
    ...shownPairs.map((pair) => [
      `Группа ${pair.chatId}`,
      `  ${pair.firstId} → ${pair.secondId} — ${pair.firstToSecond}`,
      `  ${pair.secondId} → ${pair.firstId} — ${pair.secondToFirst}`,
    ].join("\n")),
  ];

  if (rankedPairs.length > shownPairs.length) {
    lines.push("", `Показано ${shownPairs.length} из ${rankedPairs.length} пар.`);
  } else if (shownPairs.length === 0) {
    lines.push("За этот период активаций нет.");
  }

  return lines.join("\n");
};
