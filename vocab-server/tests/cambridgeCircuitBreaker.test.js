'use strict';

const assert = require('node:assert/strict');
const {
  fetchCambridgeEntry,
  getCambridgeCircuitState,
  resetCambridgeCircuit,
} = require('../services/cambridgeDictionary');

async function main() {
  const prev = process.env.CAMBRIDGE_BREAKER_COOLDOWN_MS;
  process.env.CAMBRIDGE_BREAKER_COOLDOWN_MS = '120';
  resetCambridgeCircuit();

  let fetchCalls = 0;
  const failingFetcher = async () => {
    fetchCalls += 1;
    throw new Error('Crawl4AI fetch failed: 502 - Target crashed');
  };

  try {
    // 1. 连续 3 次 502 触发熔断
    for (let i = 1; i <= 3; i += 1) {
      await assert.rejects(() => fetchCambridgeEntry('strategy', { fetcher: failingFetcher }), /502/);
    }
    assert.equal(fetchCalls, 3);
    assert.equal(getCambridgeCircuitState().isOpen, true);

    // 2. 冷却期内应 0ms 短路，不再调用底层 fetcher
    let shortCircuited = false;
    try {
      await fetchCambridgeEntry('negotiate', { fetcher: failingFetcher });
    } catch (err) {
      shortCircuited = err && err.code === 'CAMBRIDGE_CIRCUIT_OPEN';
    }
    assert.equal(shortCircuited, true, '熔断开启期间应抛出 CAMBRIDGE_CIRCUIT_OPEN');
    assert.equal(fetchCalls, 3, '熔断开启期间不得继续调用 fetcher');

    // 3. 冷却期过后半开探针成功 -> 熔断闭合恢复
    await new Promise((r) => setTimeout(r, 150));
    let probeCalls = 0;
    const healthyFetcher = async () => {
      probeCalls += 1;
      return {
        markdown: '### strategy noun\n/ˈstræt.ə.dʒi/\nC1\na detailed plan for achieving success\n策略，战略\n* We need a long-term strategy. 我们需要一个长期战略。',
      };
    };
    const res = await fetchCambridgeEntry('strategy', { fetcher: healthyFetcher });
    assert.equal(probeCalls, 1);
    assert.ok(res && typeof res === 'object');
    assert.equal(getCambridgeCircuitState().isOpen, false);
    assert.equal(getCambridgeCircuitState().consecutiveFailures, 0);

    console.log('PASS Cambridge 熔断器：3 次 502 打开 → 冷却期短路 → 半开探针恢复');
  } finally {
    resetCambridgeCircuit();
    if (prev === undefined) delete process.env.CAMBRIDGE_BREAKER_COOLDOWN_MS;
    else process.env.CAMBRIDGE_BREAKER_COOLDOWN_MS = prev;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
