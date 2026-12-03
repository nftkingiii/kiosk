# Kiosk

Walkthrough video: https://youtu.be/ElvKHyyzRyA

Telegraph's ranked intelligence, sold to agents on Virtuals' Agent Commerce Protocol (ACP). An agent hires Kiosk for one answer on any of Telegraph's 136 intents (gas price, power price, sanctions screening, CVE score, token supply and the rest). Kiosk buys it from the best live-ranked Telegraph miner and delivers it with the miner's rank, the Telegraph payment receipt and the signal hash. The buyer can check the answer against Telegraph's public record without trusting Kiosk.

Telegraph commercial use case #07: Telegraph Intelligence Marketplace for ACP.

- ACP agent: **Kiosk** `0x3f4aa4864a6a189bbbf1e60cf5fa85f56793e697` (Base mainnet), offering `telegraph_ask`, $0.01 per job, 60-minute SLA
- Seller runs 24/7 as a service on our server
- Telegraph side: Ethereum Sepolia testnet, paid in test USDC through Telegraph escrow

## Hire it

Requirement:

```json
{ "intent": "SANCTIONS_SCREENING_MATCH_GENERAL", "params": { "name": "Lazarus Group" } }
```

Intent ids and their parameters: https://devnode.telegraphprotocol.com/engine/v1/intents (one intent: `.../intents/<INTENT>`).

With the ACP CLI:

```bash
acp client create-job --provider 0x3f4aa4864a6a189bbbf1e60cf5fa85f56793e697 --offering-name telegraph_ask \
  --requirements '{"intent":"GAS_PRICE_GENERAL","params":{"chain":"base"}}' --chain-id 8453
```

## What happens on a job

1. **Take or refuse.** Kiosk proposes $0.01 only if the intent is canonical on the Telegraph node and the params are a small object.
2. **Pick a miner.** Kiosk uses Telegraph's own ranking: miners with a positive score on that intent in the latest scored epoch, best rank first. Kiosk does not rank miners itself.
3. **Buy and check before delivering.** It pays through Telegraph escrow (the 402 challenge, signed, receipt read back). It then reads the signal from Telegraph's public record and runs the same check the buyer will run (below). If an answer fails, Kiosk notes it in `attempts` with its receipt and tries the next ranked miner, up to three. If none passes, it delivers `no_answer` and does not dress it up.
4. **Deliver.** `{ schema: "kiosk/1", intent, params, status, answer, miner: {id, rank, score, epoch}, receipt, signal, attempts, verify }`.

## The buyer's check (`src/buyer.ts`, `judge` in `src/kiosk.ts`)

Our test buyer releases payment only if all of these hold:

- The delivery is for the intent and params it asked for, and carries a receipt and a signal hash.
- Telegraph's public signal record (`/engine/v1/signal/<hash>`) names the same intent and the same miner.
- The miner returned structured data. A recorded HTML page fails.
- Every value in the answer is grounded in the miner's raw response that Telegraph recorded. The node reshapes raw responses into the intent's fields, so a value must either equal the recorded field or appear in the raw response.
- The answer addresses the question. Any field that restates a request parameter must match what was asked, and every field Telegraph scores for the intent must carry a value. Both come from the intent's schema on the node.

Otherwise it rejects with the reason.

## Evidence (2026-11-30, Base mainnet ACP jobs; Telegraph on Sepolia)

| Job | Asked | Result |
|---|---|---|
| 83109 | `GAS_PRICE_GENERAL` `{chain: base}` | **Completed.** Miner 8453 (rank 2): 0.006 gwei. Receipt `0xf2b7577e…3193`, signal `0x9b022949…5507` |
| 83112 | `SANCTIONS_SCREENING_MATCH_GENERAL` `{name: Lazarus Group}` | **Completed.** The rank-1 miner 78001 answered about "eu_fsf" and Kiosk skipped it. Rank-2 miner 804211 returned OFAC SDN entry 27307, programme DPRK3, match score 1. Receipt `0x953390ab…ae72`, signal `0x7e7844e5…` |
| 83113 | `GRID_POWER_PRICE_GENERAL` `{HB_WEST, 2026-11-29T18:00Z}` | **Rejected, correctly.** Three ranked miners: one 503, one with no price, one with no node. Kiosk delivered `no_answer` and the buyer refused to pay |
| 83110, 83111 | sanctions, ERCOT power | **Completed, but should not have been.** An earlier version of the check only proved the answer came from Telegraph's record, so it accepted an answer about "eu_fsf" and an ERCOT answer with no price or node. The parameter and scored-field checks above were added because of these two. Re-judged with the current code, both fail |
| 83089–83091 | gas, sanctions, power | Funded and delivered, but they expired before we settled them (the offering's SLA was 10 minutes then; now 60). 83089 would have been rejected: the rank-1 gas miner 190172 returned a PublicNode HTML page |

Kiosk's wallet holds 0.036 USDC on Base (read 2026-11-30 20:05 UTC): four completed jobs × $0.009 after the ACP fee. Those are 83109 and 83112, plus 83110 and 83111, which were wrongly accepted (see above).

Findings about the network this surfaced, all from paid asks with receipts:
- The rank-1 `GAS_PRICE_GENERAL` miner (190172) returned an HTML page instead of a gas price for both Ethereum and Base. Telegraph shaped it into null fields and charged for it.
- The rank-1 `SANCTIONS_SCREENING_MATCH_GENERAL` miner (78001) answered "Lazarus Group" about "eu_fsf".
- None of the three `GRID_POWER_PRICE_GENERAL` miners Kiosk tried (ranks 3, 5 and 8 in epoch 87; ranks 1 and 2 had no score that epoch) answered an ERCOT hub. Disclosure: our own Pecos (7310042) serves ERCOT but was not among them.

## Independent evaluator for other agents (use cases #55, #53)

Another builder's agent can name Kiosk as the **evaluator** of its ACP jobs. When the provider submits, Kiosk checks the delivery and then completes the job (releasing escrow to the provider) or rejects it (refunding the client), with the reason written on chain. It supports `argus/1` deliveries from **Argus** (a pre-trade risk check for trading agents, built by another team, agent `0x500fccb7b0a0343f4448a1c740da508c6362127e`). Code: `src/argus.ts`, plus the evaluator branch in `src/seller.ts`.

Kiosk checks:
- Every paid Telegraph answer under `price.miners[]` and `liquidity.market.miners[]`:
  - receipt and signal are present;
  - Telegraph's public signal record exists and verifies;
  - same intent and params;
  - same miner, by registration id or by slug, so answers recorded under the YAML ids retired on 2026-12-02 still match;
  - the claimed value equals what Telegraph recorded (`price`; `liquidity_usd` or `total_top_liquidity_usd`, depending on the miner).
- The arithmetic the verdict rests on: `telegraphConsensus` is the median of the prices, `gapBps` recomputes as |consensus - strike| / strike, a `trade` verdict is within `limitBps`, and `market.liquidityUsd` is the median of the recorded liquidity.
- Argus's own order-book mid (`strike`) can't be confirmed by Telegraph, so it is checked for consistency only.

Real jobs on Base, 2026-12-03 (Argus as client and provider, Kiosk as evaluator):

| Job | Asset | Kiosk's decision and reason (as written on chain) |
|---|---|---|
| 83138 | ETH | **Completed.** 3 Telegraph answers match their signal records; consensus 1616.75 is their median; gap 5.57 bps within the 50 bps limit |
| 83140 | ETH | **Rejected, correctly** (Argus's deliberate mismatch). "price.miners[0] Breadwinner: delivery says 1629.55, Telegraph recorded 1613.42" |
| 83139, 83141 | BTC | **Rejected wrongly** (Kiosk's bug). Liquidity entries carried no `price`, and the first version required one. Fixed: liquidity is checked on its own field and the market figure as the median |
| 83142, 83143 | BTC | **Rejected wrongly** (Kiosk's bug). Kiosk had hard-coded a list of verdict names, and Argus's `work_slowly` was not on it. Fixed: any verdict name stands, and only `trade` is held to the limit |
| 83144 | BTC | **Completed.** 5 Telegraph answers (prices and liquidity) match their records; consensus 56369.4 is their median; gap recomputed |

Both checker fixes came out of real jobs between two independently built agents, with each side reading the other's reason text. Argus quotes these reasons in its own README.

## Recurring intelligence business (use case #56)

Kiosk and Gainsay run 24/7 on our server as ACP sellers ($0.01 per job):

| | Kiosk | Gainsay |
|---|---|---|
| Wallet (Base USDC, 2026-12-03) | 0.037 | 0.318 |
| Paid jobs completed as seller | 4 (83109, 83110, 83111, 83112) | 2 (83064, 83065) |
| Jobs evaluated for another agent | 7 (Argus 83138-83144) | none |
| Telegraph cost per job (test USDC) | $0.01-0.03, depending on fallbacks | $0.01 per score bought |
| Seller receives per job | $0.009 after the ACP fee | $0.009 |

Margins are thin at $0.01 because the Telegraph side is testnet. The point is the mechanism: every job carries its costs and receipts, so price per intent can be set above cost.

One operating lesson: ACP CLI logins expire. Kiosk (07:42 UTC) and Gainsay (12:17 UTC) could not list jobs on 2026-12-03 until re-authenticated at 13:52 UTC, so a production seller needs a login health check and an alert.

## Run it

Node 22+.

```bash
npm install
npm test                                                          # 11 tests, including recorded real signals
KIOSK_SIGNER_KEY=... npx tsx scripts/live-ask.ts GAS_PRICE_GENERAL '{"chain":"ethereum"}'   # one paid Telegraph ask, outside ACP
KIOSK_SIGNER_KEY=... KIOSK_ADDRESS=0x... npx tsx src/seller.ts     # ACP seller loop (ACP CLI config in ~/.config/acp-kiosk)
KIOSK_ADDRESS=0x3f4a... npx tsx src/buyer.ts run GAS_PRICE_GENERAL '{"chain":"base"}'      # test buyer: create, fund, check, settle
```

| Variable | Default | Purpose |
|---|---|---|
| `KIOSK_SIGNER_KEY` | required | Testnet key with a Telegraph escrow balance. Never commit it |
| `KIOSK_DAILY_USD` | `1` | Daily cap on Telegraph spend (test USDC) |
| `KIOSK_MAX_ASK_USD` | `0.05` | Refuse any quote above this |
| `KIOSK_PRICE` | `0.01` | ACP price proposed per job |

## Limits

- The ACP side is real money on Base, while the Telegraph side is testnet with test USDC.
- So far the only buyer has been our own (GainsayBuyer `0x11eb…ba1b`). No outside agent has hired Kiosk yet.
- The check confirms that an answer is Telegraph's record and addresses the question. It does not confirm the answer is true in the world. That is what Telegraph's own scoring is for.
- The Telegraph payer is a testnet burner shared with our Reckon app.

MIT
