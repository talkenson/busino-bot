export type SlotQuota = {
  windowStartedAt: number | null;
  windowUsed: number;
  weekStartedAt: number | null;
  weekUsed: number;
  weekResetVersion?: string | null;
  allResetVersion?: string | null;
  bonusExpiresAt: number[];
};

export type UserState = {
  displayName: string;
  coins: number;
  lastDayUtc?: number; // День, к которому относились старые дневные попытки.
  attemptCount?: number;
  extraAttempts?: number;
  slotQuota?: SlotQuota;
  lastSpinDayUtc?: number | null;
  lastTaxDayUtc?: number;
};
