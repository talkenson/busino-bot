import { CURRENT_KEY } from "../constants.ts";
import { kv } from "./kv.ts";

export type BlitzForm =
  | { id: string; status: "question" }
  | { id: string; status: "options"; question: string }
  | { id: string; status: "answer"; question: string; options: string[] };

export type ReadyBlitzQuestion = {
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
};

const formKey = (adminId: number) =>
  [CURRENT_KEY + "-blitz-form", adminId.toString()] as const;

export const startBlitzForm = async (adminId: number): Promise<void> => {
  const form: BlitzForm = { id: crypto.randomUUID(), status: "question" };
  await kv.set(formKey(adminId), form);
};

export const getBlitzForm = async (adminId: number): Promise<BlitzForm | null> => {
  return (await kv.get<BlitzForm>(formKey(adminId))).value;
};

export const setBlitzFormQuestion = async (
  adminId: number,
  previousId: string,
  question: string,
): Promise<BlitzForm | null> => {
  const key = formKey(adminId);
  const entry = await kv.get<BlitzForm>(key);
  if (!entry.value || entry.value.id !== previousId || entry.value.status !== "question") {
    return null;
  }

  const form: BlitzForm = {
    id: crypto.randomUUID(),
    status: "options",
    question,
  };
  const result = await kv.atomic().check(entry).set(key, form).commit();
  return result.ok ? form : null;
};

export const setBlitzFormOptions = async (
  adminId: number,
  previousId: string,
  options: string[],
): Promise<BlitzForm | null> => {
  const key = formKey(adminId);
  const entry = await kv.get<BlitzForm>(key);
  if (!entry.value || entry.value.id !== previousId || entry.value.status !== "options") {
    return null;
  }

  const form: BlitzForm = {
    id: crypto.randomUUID(),
    status: "answer",
    question: entry.value.question,
    options: [...options],
  };
  const result = await kv.atomic().check(entry).set(key, form).commit();
  return result.ok ? form : null;
};

export const takeBlitzForm = async (
  adminId: number,
  id: string,
  correctIndex: number,
): Promise<ReadyBlitzQuestion | null> => {
  const key = formKey(adminId);
  const entry = await kv.get<BlitzForm>(key);
  const form = entry.value;
  if (
    !form ||
    form.id !== id ||
    form.status !== "answer" ||
    !Number.isSafeInteger(correctIndex) ||
    correctIndex < 0 ||
    correctIndex >= form.options.length
  ) {
    return null;
  }

  const result = await kv.atomic().check(entry).delete(key).commit();
  if (!result.ok) return null;
  return {
    id: form.id,
    question: form.question,
    options: form.options,
    correctIndex,
  };
};
