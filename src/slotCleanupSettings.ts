import type { KvKey } from "@deno/kv";
import { getGameChatScope } from "./chatMigration.ts";
import type { ChatSettings } from "./intents/types.ts";
import { getChatSettingsKey } from "./keys.ts";
import { kv } from "./kv.ts";

export const setSlotCleanup = async (
  physicalChatId: number,
  enabled: boolean,
  receiptKey: KvKey,
): Promise<"updated" | "duplicate" | "retry"> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { chatId, checks } = await getGameChatScope(physicalChatId);
    const [settings, receipt] = await kv.getMany<[ChatSettings, boolean]>([
      getChatSettingsKey(chatId),
      receiptKey,
    ]);
    if (receipt.value) return "duplicate";

    const result = await kv.atomic()
      .check(settings, receipt, ...checks)
      .set(settings.key, { ...settings.value, slotCleanup: enabled } satisfies ChatSettings)
      .set(receiptKey, true)
      .commit();
    if (result.ok) return "updated";
  }
  return "retry";
};
