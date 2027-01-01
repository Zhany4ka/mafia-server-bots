'use strict';
// Preload in test processes only. Keep the real codec, clocks, table memory
// and bot socket handlers, but never call an external model from these tests.
if (process.env.BENCHMARK_ENABLE !== '1') process.env.BENCHMARK_DISABLE = '1';
process.env.AI_OFFLINE = '1';
const ai = require('../ai');
for (const key of Object.keys(ai)) {
  if (key.startsWith('decide')) ai[key] = async () => '';
}
ai.decideDaySpeechAndPaint = async ({ seatIdx }) => ({ message: 'Turn ' + (seatIdx + 1), paintTarget: -1 });
ai.decideDayVote = async ({ candidates }) => candidates[0];
ai.decideCartVote = async () => 2;
ai.decideNightAction = async ({ candidates }) => ({ targetIdx: candidates[0], dataFromRole: 3 });
ai.decideMafiaVote = async ({ candidates }) => candidates[candidates.length - 1];
