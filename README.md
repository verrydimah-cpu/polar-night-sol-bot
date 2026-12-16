# Polar Night Survivor — SOL Hourly Sprint Bot

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/verrydimah-cpu/polar-night-sol-bot/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/verrydimah-cpu/polar-night-sol-bot/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A guardrail-first paper-trading bot for the make.fun hourly Solana bars
template (`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF on 1-hour bars, long only, ranked by Net PnL against the
buy-and-hold baseline. Nothing trades for real.

## Strategy

Few parameters, no per-window tuning, capital preservation first:

1. **Probe** — on the first tradable bar, buy an equal 20%-of-equity probe
   across the whole universe instead of committing before any bar is seen.
2. **Survivor rebalance every 12 bars**, driven by the basket's 12-bar return:
   - basket up (> +0.5%): 100% exposure in the top-5 relative-strength symbols;
   - basket flat: 70% exposure in the top-5;
   - basket down (< −0.5%): a 15% core in the top-3 survivors plus a dip
     sleeve, with total exposure capped at 65%.
3. **Dip-buy** — a symbol down at least 3% over 12 bars whose latest close
   stopped falling is bought up to 18% weight (15% inside a down basket,
   on a 6-bar −2.5% dip).
4. **Stop** — any position worth 5% less than its cost is sold in full.

Orders are target-weight adjustments larger than 0.3% of equity, sells
first, capped at 100 bps slippage from the deciding close and at the
template's 25% per-symbol weight cap. The bot is deterministic: no clock,
no environment, no randomness.

Backtested on the kit's dev window (rolling 72-hour windows, approximate
fills at next open with 15 bps cost per side): mean Net PnL about −$100 on
$10,000 with 2.9% mean max drawdown, versus buy-and-hold at about −$279
with 6.1% drawdown. On reversed/mirrored (up-trend) variants of the same
window it averaged about +$110 with 2.9% drawdown versus buy-and-hold's
+$180–212 — it gives up some upside to cut drawdown roughly in half.

## Run

Requires Node 22.18+ (runs TypeScript as-is). The bot speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout: it reads `hello`,
then one `batch` per bar, and writes exactly one `reply` line per batch.

```sh
node main.ts
```

There are no dependencies and nothing to install; `main.ts` is the whole
entry.

## License

MIT — see [LICENSE](LICENSE).

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
