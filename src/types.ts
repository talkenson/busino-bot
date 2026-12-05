export type UserState = {
  displayName: string;
  coins: number;
  lastDayUtc: number; // День, к которому относятся счётчики попыток.
  attemptCount: number;
  extraAttempts?: number;
  lastSpinDayUtc?: number | null;
  lastTaxDayUtc?: number;
};
