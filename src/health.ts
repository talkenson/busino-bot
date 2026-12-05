export const createHealthCheck = (
  isReady: () => boolean,
  readStorage: () => Promise<unknown>,
  timeoutMs = 1500,
) => {
  let probe: Promise<boolean> | undefined;

  return async (): Promise<Response> => {
    if (!isReady()) return Response.json({ ok: false }, { status: 503 });

    // Share an outstanding KV call across probes while storage is unavailable.
    probe ??= Promise.resolve()
      .then(readStorage)
      .then(() => true, () => false)
      .finally(() => { probe = undefined; });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const ok = await Promise.race([probe, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    return Response.json({ ok }, { status: ok ? 200 : 503 });
  };
};
