import { getRandomFromArray, getSafeNumber, plural } from "./utils.ts";
import { round } from "./generators/utils.ts";
import { DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP } from "../constants.ts";
import { getDateFromMillis } from "./dayMath.ts";
import type { SlotLimits, SlotQuotaPolicy } from "./slotQuota.ts";

const formatGameTime = (timestamp: number) =>
  getDateFromMillis(timestamp).toFormat("dd.LL 'в' HH:mm");

export const locales = {
  horsesHelp() {
    return "Ставки принимаются в общий банк группы до старта забега. Можно ставить на любую из четырёх лошадей и докладывать на неё снова. Коэффициенты меняются вместе с банком и фиксируются при старте.\n\
/horse bet <i>номер-лошади</i> <i>сумма</i> — поставить на лошадь\n\
/horse info — посмотреть банк и текущие коэффициенты\n\
/horse result — результат последнего забега\n\n\
Если выиграет лошадь, на которую никто не поставил, весь банк забирает казино.";
  },

  topPlayers() {
    return getRandomFromArray([
      "🏆 Топ игроков 🏆",
      "Мажоры нашего казино 🤑",
      "🥇 Топ игроков 🥇",
    ]);
  },

  doNotCheat() {
    return getRandomFromArray([
      "Не пытайся меня обмануть! 😡",
      "Ты думаешь, что я не замечу? 🧐",
      "Не обманывай меня! 😠",
    ]);
  },

  attemptsLimit(limits: SlotLimits) {
    return `Лимит круток исчерпан.\n${locales.slotLimits(limits)}`;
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
    const next = limits.nextSpinAt === null
      ? ""
      : `Следующая крутка ${formatGameTime(limits.nextSpinAt)} (UTC+7).`;
    return [
      `Круток в окне — ${limits.windowRemaining} из ${limits.windowLimit} (${windowReset}).`,
      `За неделю — ${limits.weekRemaining} из ${limits.weekLimit} (${weekReset}).`,
      bonuses,
      next,
    ].filter(Boolean).join("\n");
  },

  notEnoughCoins(coins: number) {
    return `${getRandomFromArray([
      "А ты думал, что я тебе деньги дам? 😂",
      "Кажется, у кого-то закончились монеты. 😢",
    ])} \nКрутить барабан стоит ${coins} монет.`;
  },

  win(wonCoins: number, lostCoins: number) {
    const targetCoins = wonCoins - lostCoins;
    const pluralizedWonCoins = plural(targetCoins, [
      "монету",
      "монеты",
      "монет",
    ]);

    return getRandomFromArray([
      `Поздравляю, ты выиграл <i>${wonCoins} - ${lostCoins} (ставка) = <b>${targetCoins} ${pluralizedWonCoins}</b></i>! 🎉 Наслаждайся своей удачей и продолжай играть, чтобы еще больше увеличить свой капитал!`,
      `Ого, ты сегодня и правда везунчик! Твой выигрыш составил <i>${wonCoins} - ${lostCoins} (ставка) = <b>${targetCoins} ${pluralizedWonCoins}</b></i>! 💰 Поздравляю с впечатляющим результатом! Наслаждайся игрой и не забывай, что завтра тебе всегда доступно еще больше возможностей!`,
      `Лед тронулся! Ты сорвал куш в размере <i>${wonCoins} - ${lostCoins} (ставка) = <b>${targetCoins} ${pluralizedWonCoins}</b></i>! 💸 Поздравляю с великолепным выигрышем! Теперь у тебя много вариантов, как потратить свои новые сокровища!`,
      `Господи, удача на тебе улыбается! 😃 Ты выиграл <i>${wonCoins} - ${lostCoins} (ставка) = <b>${targetCoins} ${pluralizedWonCoins}</b></i> и сделал свой день ярче! Продолжай в том же духе и получай еще больше радости от игры!`,
    ]);
  },

  lose(lostAmount: number, compensation: number) {
    const pluralizedLostAmount = plural(
      lostAmount - compensation,
      ["монету", "монеты", "монет"],
      true,
    );

    return getRandomFromArray([
      `Ай-ай-ай, сегодня удача не на твоей стороне! Ты потерял <i>${lostAmount} - ${compensation} (компенсация) = <b>${pluralizedLostAmount}</b></i> 💸 Не унывай, в следующий раз обязательно повезет!`,
      `Ой-ой, кажется, сегодня тебе не суждено было победить. Твой банковский баланс стал на <i>${lostAmount} - ${compensation} (компенсация) = <b>${pluralizedLostAmount}</b></i> меньше 🙇‍♂️ Но не расстраивайся, у тебя всегда есть возможность вернуться и сорвать большой куш!`,
      `Упс, казино победило сегодня. Ты потерял <i>${lostAmount} - ${compensation} (компенсация) = <b>${pluralizedLostAmount}</b></i> в этой игре. Не отчаивайся, следующий расклад обязательно будет в твою пользу!`,
    ]);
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
    return `\nℹ️ <i>Кто-то может применить подарочный код в личке \n<code>/redeem ${code}</code> и получить бонусную крутку сверх лимита за 5 часов. Она стоит столько же, сколько обычная крутка, расходует недельную квоту и действует 5 часов. Кто же окажется самым быстрым?</i>`;
  },

  freespinRedeemedQuote() {
    return `\n✅ <i>Тут был подарочный код, но он уже активирован! \nМожет повезет в следующий раз?</i>`;
  },

  help(slotPrice: number, policy: SlotQuotaPolicy) {
    return [
      "Привет! Я чат-бот казино и готов рассказать тебе о правилах наших игр и функциях.",
      "",
      '🎰 В игре "Слоты" у нас есть несколько выигрышных комбинаций:',
      "- Если выпадает 3 семерки, ты выиграешь 77 монет.",
      "- Если выпадает 3 лимона, ты выиграешь 30 монет.",
      "- Если выпадает 3 ягоды, ты выиграешь 23 монеты.",
      "- Если выпадает 3 бара, ты получишь 21 монету.",
      "- Если выпадает 2 одинаковых символа, то выигрыш составит 4 + ценности всех значков монет.",
      "- Во всех остальных случаях вы получите компенсацию из суммы ценностей значков.",
      "",
      `Каждая круточка стоит ${plural(slotPrice, ["монету", "монеты", "монет"], true)}.`,
      "",
      `Можно сделать до ${policy.windowLimit} круток за 5 часов и до ${policy.weekLimit} за 7 дней.`,
      "Пятичасовое окно и недельный отсчёт начинаются с первой крутки. После истечения недельной квоты или общего сброса новая неделя начнётся со следующей крутки.",
      "Редим даёт бонусную крутку сверх пятичасовой квоты. Она расходует недельную квоту и стоит столько же, сколько обычная.",
      "Кстати, иногда выпадают подарочные коды с круток других игроков, следи за чатом!",
      "",
      "💰 /top показывает рейтинг текущей группы, а /topall — рейтинг всех групп по лучшему балансу каждого игрока.",
      "",
      "🤔 Если у тебя возникнут вопросы или нужна помощь, не стесняйся спросить! Я всегда готов помочь.",
      "",
      "Удачи на наших играх! 🍀",
    ].join("\n");
  },
};
