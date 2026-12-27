export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.NEXT_PHASE === "phase-production-build") return;
    const state = globalThis as typeof globalThis & { maintenanceStarted?: boolean };
    if (state.maintenanceStarted) return;
    state.maintenanceStarted = true;
    const { refreshDueSources } = await import("./lib/node-cache");
    const { refreshDueRemoteRulesets } = await import("./lib/remote-rulesets");
    async function tick() {
      const results = await Promise.allSettled([refreshDueSources(), refreshDueRemoteRulesets()]);
      if (results.some(r => r.status === "rejected")) console.error("部分定时更新未完成，下轮重试");
      setTimeout(tick, 15 * 60 * 1000).unref();
    }
    setTimeout(tick, 15000).unref();
  }
}
