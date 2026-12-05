export type ChatData = {
  username: string;
  name: string;
};

export type ChatSettings = {
  slotCleanup?: boolean;
};

export const createDefaultSettings = (): ChatSettings => ({});
