import { CURRENT_KEY, DENOKV_HOST } from "../../constants";
import { collectList } from "../kv";
import { parseUserStateKey } from "../scopeUtils.ts";
import { sendEvents } from "../report/reporter";
import type { UserState } from "../types";

export const syncUsers = async () => {
  const all = await collectList<UserState>([CURRENT_KEY]);
  const res: { displayName: string; user_id: string; chat_id: string }[] = [];
  for (const v of all) {
    const parts = parseUserStateKey(v.key, CURRENT_KEY);
    if (!parts) continue;
    res.push({
      displayName: v.value.displayName,
      user_id: parts.userId,
      chat_id: parts.chatId,
    });
  }

  await sendEvents(
    res.map((v) => ({
      event_type: "user_map",
      payload: {
        display_name: v.displayName,
        user_id: v.user_id,
        chat_id: v.chat_id,
      },
    })),
  );

  return res.length;
};

if (import.meta.main) {
  console.log("Syncing users... on", DENOKV_HOST);

  await syncUsers();

  console.log("synced");
}
