import { describe, expect, it } from "bun:test";
import {
  getBlitzForm,
  setBlitzFormOptions,
  setBlitzFormQuestion,
  startBlitzForm,
  takeBlitzForm,
} from "./blitzForm.ts";

describe("blitz form", () => {
  it("moves through fresh steps and invalidates earlier buttons", async () => {
    const adminId = Math.floor(Math.random() * 1_000_000_000) + 1;
    await startBlitzForm(adminId);

    const questionStep = await getBlitzForm(adminId);
    expect(questionStep?.status).toBe("question");
    if (questionStep?.status !== "question") throw new Error("Expected question step");

    const optionsStep = await setBlitzFormQuestion(
      adminId,
      questionStep.id,
      "Сколько ног у двух лошадей?",
    );
    expect(optionsStep?.status).toBe("options");
    if (optionsStep?.status !== "options") throw new Error("Expected options step");
    expect(optionsStep.id).not.toBe(questionStep.id);

    expect(await setBlitzFormOptions(adminId, questionStep.id, ["Четыре", "Восемь"])).toBeNull();
    const answerStep = await setBlitzFormOptions(
      adminId,
      optionsStep.id,
      ["Четыре", "Восемь"],
    );
    expect(answerStep?.status).toBe("answer");
    if (answerStep?.status !== "answer") throw new Error("Expected answer step");
    expect(answerStep.id).not.toBe(optionsStep.id);

    expect(await takeBlitzForm(adminId, optionsStep.id, 0)).toBeNull();
    expect(await takeBlitzForm(adminId, answerStep.id, 2)).toBeNull();
    expect(await getBlitzForm(adminId)).toEqual(answerStep);

    const [first, second] = await Promise.all([
      takeBlitzForm(adminId, answerStep.id, 1),
      takeBlitzForm(adminId, answerStep.id, 0),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const taken = first ?? second;
    expect(taken).toMatchObject({
      id: answerStep.id,
      question: "Сколько ног у двух лошадей?",
      options: ["Четыре", "Восемь"],
    });
    expect([0, 1]).toContain(taken?.correctIndex);
    expect(await getBlitzForm(adminId)).toBeNull();
  });

  it("replacing a draft prevents a delayed callback from taking the new one", async () => {
    const adminId = Math.floor(Math.random() * 1_000_000_000) + 1;
    await startBlitzForm(adminId);
    const old = await getBlitzForm(adminId);
    if (old?.status !== "question") throw new Error("Expected question step");
    const oldOptions = await setBlitzFormQuestion(adminId, old.id, "Old question");
    if (oldOptions?.status !== "options") throw new Error("Expected options step");

    await startBlitzForm(adminId);
    expect(await setBlitzFormOptions(adminId, oldOptions.id, ["Old A", "Old B"])).toBeNull();
    const current = await getBlitzForm(adminId);
    expect(current).not.toEqual(oldOptions);
  });
});
