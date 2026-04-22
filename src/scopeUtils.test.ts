import { describe, expect, it } from "bun:test";
import {
  applyRunGetUserGroupChat,
  applyRunPayGroupChat,
  isGameChatType,
  parseUserStateKey,
  resolveCodegenTargetChat,
  parseRunGetUserArgs,
  parseRunPayArgs,
} from "./scopeUtils.ts";
import { CURRENT_KEY } from "../constants.ts";

describe("isGameChatType", () => {
  it("accepts private, group, supergroup", () => {
    expect(isGameChatType("private")).toBe(true);
    expect(isGameChatType("group")).toBe(true);
    expect(isGameChatType("supergroup")).toBe(true);
  });
  it("rejects channel", () => {
    expect(isGameChatType("channel")).toBe(false);
  });
  it("rejects undefined", () => {
    expect(isGameChatType(undefined)).toBe(false);
  });
});

describe("parseUserStateKey", () => {
  it("extracts chat and user from 3-segment key", () => {
    const key = [CURRENT_KEY, "-1001", "42"] as const;
    expect(parseUserStateKey(key, CURRENT_KEY)).toEqual({
      chatId: "-1001",
      userId: "42",
    });
  });
  it("returns null for wrong currentKey", () => {
    const key = [CURRENT_KEY, "1", "2"] as const;
    expect(parseUserStateKey(key, "other")).toBeNull();
  });
  it("returns null for non-3 length", () => {
    expect(parseUserStateKey([CURRENT_KEY, "1"] as any, CURRENT_KEY)).toBeNull();
  });
});

describe("resolveCodegenTargetChat", () => {
  it("uses ctx chat in group", () => {
    expect(
      resolveCodegenTargetChat({
        chatType: "group",
        ctxChatId: -100,
        restAfterCommand: "",
      }),
    ).toEqual({ ok: true, targetChatId: -100 });
  });
  it("parses id in private", () => {
    expect(
      resolveCodegenTargetChat({
        chatType: "private",
        ctxChatId: 1,
        restAfterCommand: "-10042",
      }),
    ).toEqual({ ok: true, targetChatId: -10042 });
  });
  it("fails private without arg", () => {
    const r = resolveCodegenTargetChat({
      chatType: "private",
      ctxChatId: 1,
      restAfterCommand: "  ",
    });
    expect(r.ok).toBe(false);
  });
  it("fails in channel", () => {
    const r = resolveCodegenTargetChat({
      chatType: "channel",
      ctxChatId: 1,
      restAfterCommand: "",
    });
    expect(r.ok).toBe(false);
  });
});

describe("parseRunPayArgs", () => {
  it("in group: user + amount", () => {
    const r = parseRunPayArgs("group", ["99", "10"]);
    expect(r).toEqual({
      ok: true,
      targetChatId: 0,
      forUserId: 99,
      amount: 10,
    });
  });
  it("in private: three args", () => {
    const r = parseRunPayArgs("private", ["-5", "99", "10"]);
    expect(r).toEqual({
      ok: true,
      targetChatId: -5,
      forUserId: 99,
      amount: 10,
    });
  });
  it("apply group chat fills from ctx", () => {
    const p = applyRunPayGroupChat(
      { ok: true, targetChatId: 0, forUserId: 1, amount: 2 },
      -100,
    );
    expect(p).toEqual({
      ok: true,
      targetChatId: -100,
      forUserId: 1,
      amount: 2,
    });
  });
  it("in channel: pay fails", () => {
    const r = parseRunPayArgs("channel", ["1", "2"]);
    expect(r.ok).toBe(false);
  });
  it("applyRunPayGroupChat leaves private parse unchanged", () => {
    const p = parseRunPayArgs("private", ["-1", "2", "3"]);
    expect(applyRunPayGroupChat(p as any, 999)).toEqual(p);
  });
});

describe("parseRunGetUserArgs", () => {
  it("in group: one user id", () => {
    const r = applyRunGetUserGroupChat(
      parseRunGetUserArgs("group", ["77"]),
      -200,
    );
    expect(r).toEqual({ ok: true, targetChatId: -200, forUserId: 77 });
  });
  it("in private: two ids", () => {
    expect(parseRunGetUserArgs("private", ["-5", "77"])).toEqual({
      ok: true,
      targetChatId: -5,
      forUserId: 77,
    });
  });
  it("in channel: getUser fails", () => {
    const r = parseRunGetUserArgs("channel", ["1"]);
    expect(r.ok).toBe(false);
  });
  it("applyRunGetUserGroupChat leaves private parse unchanged", () => {
    const p = parseRunGetUserArgs("private", ["-1", "2"]);
    expect(applyRunGetUserGroupChat(p as any, 999)).toEqual(p);
  });
});

describe("parseUserStateKey edge cases", () => {
  it("null when empty string segment", () => {
    const key = [CURRENT_KEY, "", "42"] as any;
    expect(parseUserStateKey(key, CURRENT_KEY)).toBeNull();
  });
});

describe("resolveCodegenTargetChat supergroup", () => {
  it("uses ctx like group", () => {
    expect(
      resolveCodegenTargetChat({
        chatType: "supergroup",
        ctxChatId: -200,
        restAfterCommand: "ignored",
      }),
    ).toEqual({ ok: true, targetChatId: -200 });
  });
  it("rejects non-numeric in private", () => {
    const r = resolveCodegenTargetChat({
      chatType: "private",
      ctxChatId: 1,
      restAfterCommand: "abc",
    });
    expect(r.ok).toBe(false);
  });
  it("rejects zero id in private", () => {
    const r = resolveCodegenTargetChat({
      chatType: "private",
      ctxChatId: 1,
      restAfterCommand: "0",
    });
    expect(r.ok).toBe(false);
  });
});
