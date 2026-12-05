import { getRandomFromArray, getSafeNumber, plural } from "./utils.ts";
import { round } from "./generators/utils.ts";
import { DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP } from "../constants.ts";
import { getDateFromMillis } from "./dayMath.ts";
import type { SlotLimits, SlotQuotaPolicy } from "./slotQuota.ts";
import { PAIR_BONUSES, STAKE_PRICE, TRIPLE_PAYOUTS } from "./slotPrize.ts";

const formatGameTime = (timestamp: number) =>
  getDateFromMillis(timestamp).toFormat("dd.LL 'в' HH:mm");

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const availableSlotSpins = (limits: SlotLimits) =>
  Math.min(limits.windowRemaining + limits.bonusRemaining, limits.weekRemaining);

const nextSlotSpin = (timestamp: number) =>
  `Следующая крутка ${formatGameTime(timestamp)} (UTC+7).`;

export const locales = {
  horsesHelp() {
    return "Ставки принимаются в общий банк группы до старта забега. Можно ставить на любую из четырёх лошадей и докладывать на неё снова. Коэффициенты меняются вместе с банком и фиксируются при старте.\n\
/horse bet <i>номер-лошади</i> <i>сумма</i> — поставить на лошадь\n\
/horse info — посмотреть банк и текущие коэффициенты\n\
/horse result — результат последнего забега\n\
/horse time — время ежедневного старта\n\n\
Если выиграет лошадь, на которую никто не поставил, весь банк забирает казино.";
  },

  topPlayers() {
    return getRandomFromArray([
      "🏆 Топ игроков 🏆",
      "Мажоры нашего казино 🤑",
      "🥇 Топ игроков 🥇",
    ]);
  },

  attemptsLimit(limits: SlotLimits) {
    return [
      "Лимит круток исчерпан.",
      limits.nextSpinAt !== null ? nextSlotSpin(limits.nextSpinAt) : "",
    ].filter(Boolean).join(" ");
  },

  slotLimits(limits: SlotLimits) {
    const windowReset = limits.windowResetsAt === null
      ? "окно начнётся с первой крутки"
      : `сброс ${formatGameTime(limits.windowResetsAt)}`;
    const weekReset = limits.weekResetsAt === null
      ? "новая неделя начнётся с первой крутки"
      : `сброс ${formatGameTime(limits.weekResetsAt)}`;
    const bonuses = limits.bonusRemaining > 0
      ? `Бонусных круток — ${limits.bonusRemaining}.`
      : "";
    const next = limits.nextSpinAt === null ? "" : nextSlotSpin(limits.nextSpinAt);
    return [
      `Доступно сейчас — ${availableSlotSpins(limits)}.`,
      `За 5 часов — ${limits.windowRemaining} из ${limits.windowLimit} (${windowReset}).`,
      `За неделю — ${limits.weekRemaining} из ${limits.weekLimit} (${weekReset}).`,
      bonuses,
      next,
    ].filter(Boolean).join("\n");
  },

  notEnoughCoins(coins: number) {
    return `Не хватает монет. Крутка стоит ${plural(coins, ["монету", "монеты", "монет"], true)}.`;
  },

  slotResult(delta: number, balance: number, jackpot: boolean, name?: string) {
    const value = delta === 0
      ? "В ноль"
      : `${delta > 0 ? "+" : "−"}${plural(Math.abs(delta), ["монета", "монеты", "монет"], true)}`;
    return [
      jackpot ? "🎰 777!" : "🎰",
      name ? `<b>${escapeHtml(name)}</b> ·` : "",
      `${value} · баланс <b>${balance}</b>`,
    ].filter(Boolean).join(" ");
  },

  slotAvailability(limits: SlotLimits) {
    if (limits.nextSpinAt !== null) {
      const exhausted = limits.weekRemaining === 0 ? "Недельный лимит исчерпан. " : "";
      return exhausted + nextSlotSpin(limits.nextSpinAt);
    }
    const remaining = availableSlotSpins(limits);
    const weekLimitsSpins = limits.weekRemaining <= limits.windowRemaining + limits.bonusRemaining;
    const count = plural(remaining, ["крутка", "крутки", "круток"], true);
    return `Ещё ${count}${weekLimitsSpins ? " до конца игровой недели" : ""}.`;
  },

  bankTax(tax: number, days: number) {
    if (tax === 0) {
      return "\nЗа это время налог на сбережения не начислился.";
    }
    const period = plural(days, ["день", "дня", "дней"], true);
    const amount = plural(Math.abs(tax), ["монету", "монеты", "монет"], true);
    if (tax < 0) {
      return `\nПополнение сбережений за ${period} составило ${amount}.`;
    }
    return `\nНалог на сбережения за ${period} составил ${amount}.`;
  },

  gasReminder(gasAmount: number) {
    const pluralizedCoins = plural(
      gasAmount,
      ["монету", "монеты", "монет"],
      true,
    );

    return `<i>Кстати, за эту операцию сняли еще ${pluralizedCoins}</i>`;
  },

  yourBalance(coins: number) {
    const pluralizedCoins = plural(coins, ["монета", "монеты", "монет"], true);

    return `Твой баланс: <b>${pluralizedCoins}</b>`;
  },

  yourBalanceHidden() {
    return `Вы не крутили уже ${plural(DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP, ["день", "дня", "дней"], true)}, поэтому скрыты из топа.\nПокрутите хотя бы раз чтобы снова попасть в топ!`;
  },

  hiddenReminder() {
    return "Если Вам кажется что Вы должны быть в топе, а Вас там нет – проверьте что Вы крутили последнее время, или нажмите /balance";
  },

  stakesCreated(stakesCount: number) {
    if (stakesCount === 0) {
      return "<b>Пока не было ни одной ставки</b>";
    }

    const pluralizedCount = plural(
      stakesCount,
      ["ставка", "ставки", "ставок"],
      true,
    );

    return `<b>В общем банке группы — ${pluralizedCount}</b>`;
  },

  koefs(ks: Record<number | string, number>) {
    const horseKs = Object.entries(ks).reduce((acc, [horseId, k]) => {
      const { safe, value } = getSafeNumber(k);
      acc += `Лошадь ${Number(horseId) + 1}: <i>${
        safe ? `x${round(value, 3)}` : "ставок пока нет"
      }</i>\n`;
      return acc;
    }, "");

    return `<b>Коэффициенты:</b>\n${horseKs}`;
  },

  freespinQuote(code: string) {
    return `🎁 Бонус сверх пятичасовой квоты — <code>/redeem ${code}</code> в личке с ботом. Бонус действует 5 часов, крутка стоит как обычная и входит в недельный лимит.`;
  },

  freespinRedeemedQuote() {
    return "✅ Подарочный код уже использован.";
  },

  help(slotPrice: number, policy: SlotQuotaPolicy) {
    return [
      `Отправь 🎰, чтобы сыграть. Крутка стоит ${plural(slotPrice, ["монету", "монеты", "монет"], true)}.`,
      `Лимиты — ${policy.windowLimit} за 5 часов и ${policy.weekLimit} за 7 дней с первой крутки в каждом периоде.`,
      "",
      `Выплаты за тройки — семёрки ${TRIPLE_PAYOUTS[3]}, лимоны ${TRIPLE_PAYOUTS[2]}, вишни ${TRIPLE_PAYOUTS[1]}, бары ${TRIPLE_PAYOUTS[0]}.`,
      `Бары и вишни дают по ${STAKE_PRICE[0]}, лимоны по ${STAKE_PRICE[2]}, семёрки по ${STAKE_PRICE[3]}. За три разных символа выплачивается их сумма.`,
      `За пару к сумме прибавляется ${PAIR_BONUSES[3]} для семёрок, ${PAIR_BONUSES[2]} для лимонов или ${PAIR_BONUSES[0]} для остальных.`,
      "",
      "/balance — баланс · /limit — крутки и время сброса",
      "/horse info — скачки · /top — топ группы · /topall — общий топ",
      "/slotcleanup — статус очистки слотов в группе",
    ].join("\n");
  },
};
