// SPDX-License-Identifier: GPL-3.0

const SUI = "0x" + "2".padStart(64, "0") + "::sui::SUI";
const USDC = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

function exactCoinType(value: string): string | null {
  const match = /^0x([0-9a-fA-F]{1,64})::([a-zA-Z_][a-zA-Z0-9_]*)::([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(value);
  return match ? `0x${match[1].toLowerCase().padStart(64, "0")}::${match[2]}::${match[3]}` : null;
}

export function fundingMarket(network: string, selected: string | undefined, requested: string) {
  if (network !== "mainnet" || !selected || exactCoinType(selected) !== exactCoinType(requested)) return null;
  const target = exactCoinType(requested);
  if (target === USDC) return { target, source: SUI, targetSymbol: "USDC", sourceSymbol: "SUI", url: "https://www.bitpont.com/swap/sui/sui/usdc/" };
  if (target === SUI) return { target, source: USDC, targetSymbol: "SUI", sourceSymbol: "USDC", url: "https://www.bitpont.com/swap/sui/usdc/sui/" };
  return null;
}

type Balance = { coinType: string; balance: string };

function readBalance(result: Balance, expected: string): bigint {
  if (typeof result.coinType !== "string" || exactCoinType(result.coinType) !== expected ||
      typeof result.balance !== "string" || !/^\d+$/.test(result.balance)) {
    throw new Error("Balance identity could not be verified.");
  }
  return BigInt(result.balance);
}

/** No quote, address, amount or payment metadata is sent to the hosted service. */
export async function inspectFunding(
  market: NonNullable<ReturnType<typeof fundingMarket>>,
  amount: number,
  getBalance: (coinType: string) => Promise<Balance>,
) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Invalid payment amount.");
  const balance = readBalance(await getBalance(market.target), market.target);
  if (balance >= BigInt(amount)) return { state: "funded" as const };
  const shortage = BigInt(amount) - balance;
  // A zero SUI balance cannot pay for an ordinary same-chain swap. Never offer
  // an automatic gasless path or assume that a positive balance covers gas.
  let url: string | null = null;
  if (market.target !== SUI || balance > 0n) {
    try {
      const sourceBalance = readBalance(await getBalance(market.source), market.source);
      if (sourceBalance > 0n) url = market.url;
    } catch { /* The shortfall is known but the alternative is not. */ }
  }
  return { state: "shortfall" as const, shortage, url, targetSymbol: market.targetSymbol, sourceSymbol: market.sourceSymbol };
}

/** Fail closed on a stale or non-pending checkout before the caller can sign. */
export async function inspectPendingFunding(
  market: NonNullable<ReturnType<typeof fundingMarket>>,
  amount: number,
  isCurrent: () => boolean,
  getStatus: () => Promise<unknown>,
  getBalance: (coinType: string) => Promise<Balance>,
) {
  if (!isCurrent()) return { state: "stale" as const };
  const status = await getStatus();
  if (!isCurrent()) return { state: "stale" as const };
  if (status !== "PENDING") return { state: "not-pending" as const };
  const check = await inspectFunding(market, amount, async (type) => {
    if (!isCurrent()) throw new Error("Checkout changed.");
    return getBalance(type);
  });
  // Another payment method can settle the checkout while the wallet RPC is in flight.
  // Recheck before either requesting a signature or suggesting more funding.
  if (!isCurrent()) return { state: "stale" as const };
  const latestStatus = await getStatus();
  if (!isCurrent()) return { state: "stale" as const };
  return latestStatus === "PENDING" ? check : { state: "not-pending" as const };
}
