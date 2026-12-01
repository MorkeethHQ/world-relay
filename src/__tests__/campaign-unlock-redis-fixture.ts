// In-memory substitute for the guarded Redis transitions used by the unit tests.
export function mockUnlockEval(
  values: Map<string, unknown>,
  addRetry: (key: string, member: string) => unknown,
  failBeforeReserve = () => false,
  failBeforeClaim = () => false,
) {
  return async (script: string, keys: string[], args: (string | number)[]) => {
    const [owner, nextAttempt, nextState, limit, revertedHash, member] = args;
    const [attemptKey, stateKey, countKey, lockKey, retryKey] = keys;
    if (script.includes('return redis.call("DEL"')) {
      return values.get(attemptKey) === owner && values.delete(attemptKey) ? 1 : 0;
    }
    const attempt = JSON.parse(String(values.get(attemptKey) ?? "null"));
    if (keys.length === 2) {
      if (failBeforeClaim()) throw new Error("claim unavailable before dispatch");
      if (values.get(stateKey) !== owner || attempt?.phase !== "ready") return 0;
      values.set(attemptKey, nextAttempt);
      return 1;
    }
    if (failBeforeReserve()) throw new Error("reservation unavailable");
    if (values.get(lockKey) !== owner) return 0;
    const state = JSON.parse(String(values.get(stateKey) ?? "{}"));
    if (state.paid) return 0;
    if (attempt?.phase === "ready") return 1;
    let count = Number(values.get(countKey) ?? 0);
    if (!Number.isSafeInteger(count) || count < 0) return 0;
    if (!revertedHash) {
      if (attempt || state.reserved || typeof state.payTx === "string" || ++count > Number(limit)) return 0;
    } else if (!state.reserved || !count || (attempt ? attempt.hash !== revertedHash || attempt.retryOf : state.payTx !== revertedHash)) {
      return 0;
    }
    addRetry(retryKey, String(member));
    values.set(attemptKey, nextAttempt);
    values.set(stateKey, nextState);
    values.set(countKey, count);
    return 1;
  };
}
