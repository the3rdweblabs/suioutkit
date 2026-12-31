import assert from "node:assert/strict";
import { test } from "node:test";
import { fundingMarket, inspectFunding, inspectPendingFunding } from "../src/utils/funding.ts";

const SUI = "0x2::sui::SUI";
const USDC = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
const sui = fundingMarket("mainnet", SUI, SUI);
const usdc = fundingMarket("mainnet", USDC, USDC);

test("matches only the selected canonical mainnet SUI and native USDC", () => {
  assert.equal(sui.url, "https://www.bitpont.com/swap/sui/usdc/sui/");
  assert.equal(usdc.url, "https://www.bitpont.com/swap/sui/sui/usdc/");
  assert.deepEqual(fundingMarket("mainnet", SUI, sui.target), sui);
  for (const [network, selected, requested] of [
    ["testnet", SUI, SUI], ["mainnet", USDC, SUI], ["mainnet", undefined, USDC],
    ["mainnet", "USDC", "USDC"], ["mainnet", "0x1::usdc::USDC", "0x1::usdc::USDC"],
    ["mainnet", "0x2::SUI::SUI", "0x2::SUI::SUI"],
  ]) assert.equal(fundingMarket(network, selected, requested), null);
});

test("funded accepted asset never triggers a source lookup or link", async () => {
  for (const market of [sui, usdc]) {
    let reads = 0;
    const result = await inspectFunding(market, 10, async (type) => {
      reads++;
      assert.equal(type, market.target);
      return { coinType: type, balance: "10" };
    });
    assert.deepEqual(result, { state: "funded" });
    assert.equal(reads, 1);
  }
});

test("shortfalls expose only a fixed market, not payer data", async () => {
  for (const market of [sui, usdc]) {
    const result = await inspectFunding(market, 20, async (type) => ({
      coinType: type, balance: type === market.target ? "5" : "100",
    }));
    assert.equal(result.state, "shortfall");
    assert.equal(result.shortage, 15n);
    assert.equal(result.url, market.url);
    const url = new URL(result.url);
    assert.equal(url.origin, "https://www.bitpont.com");
    assert.equal(url.search, "");
    assert.equal(url.hash, "");
  }
});

test("zero SUI gas balance, zero or unknown source do not advertise a swap", async () => {
  let reads = 0;
  const noGas = await inspectFunding(sui, 10, async (type) => {
    reads++;
    return { coinType: type, balance: "0" };
  });
  assert.equal(noGas.url, null);
  assert.equal(reads, 1);
  for (const bad of ["0", "NaN", "-1", "1.1", null]) {
    const result = await inspectFunding(usdc, 10, async (type) => {
      if (type !== usdc.target && bad === null) throw Error("RPC offline");
      return { coinType: type, balance: type === usdc.target ? "5" : bad };
    });
    assert.equal(result.url, null);
  }
});

test("invalid amount or destination identity cannot prove a shortfall", async () => {
  for (const amount of [0, -1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(inspectFunding(usdc, amount, async () => { throw Error("must not read"); }), /Invalid payment amount/);
  }
  for (const bad of ["-1", "1e4", "1.2", "", "NaN", 10, ["10"]]) {
    await assert.rejects(inspectFunding(usdc, 10, async () => ({ coinType: USDC, balance: bad })), /identity/);
  }
  await assert.rejects(inspectFunding(usdc, 10, async () => ({ coinType: SUI, balance: "0" })), /identity/);
});

test("terminal or unknown checkout status never reads wallet balances", async () => {
  for (const status of ["EXPIRED", "PROCESSING", "SETTLED", null, undefined]) {
    const result = await inspectPendingFunding(usdc, 10, () => true, async () => status, async () => {
      assert.fail("must not read balance");
    });
    assert.deepEqual(result, { state: "not-pending" });
  }
});

test("wallet or checkout changes discard delayed status and balance results", async () => {
  let current = true;
  const isCurrent = () => current;
  const statusResult = await inspectPendingFunding(usdc, 10, isCurrent, async () => {
    current = false;
    return "PENDING";
  }, async () => assert.fail("must not read after stale status"));
  assert.deepEqual(statusResult, { state: "stale" });
  current = true;
  const balanceResult = await inspectPendingFunding(usdc, 10, isCurrent, async () => "PENDING", async (type) => {
    current = false;
    return { coinType: type, balance: "100" };
  });
  assert.deepEqual(balanceResult, { state: "stale" });
});

test("a checkout completed during either balance read cannot prompt payment or funding", async () => {
  for (const [balance, finalStatus] of [["10", "SETTLED"], ["5", "PROCESSING"], ["0", "EXPIRED"], ["10", null]]) {
    let status = "PENDING";
    const result = await inspectPendingFunding(usdc, 10, () => true, async () => status, async (type) => {
      if (balance === "10" || type === usdc.source) status = finalStatus;
      return { coinType: type, balance: type === usdc.target ? balance : "100" };
    });
    assert.deepEqual(result, { state: "not-pending" });
  }
});

test("rechecks status after balance reads and discards a late result on wallet change", async () => {
  let current = true;
  const calls = [];
  const result = await inspectPendingFunding(sui, 10, () => current, async () => {
    calls.push("status");
    if (calls.length > 1) current = false;
    return "PENDING";
  }, async (type) => {
    calls.push("balance");
    return { coinType: type, balance: "10" };
  });
  assert.deepEqual(calls, ["status", "balance", "status"]);
  assert.deepEqual(result, { state: "stale" });
});

test("a still-pending checkout keeps its funded or shortfall result", async () => {
  for (const balance of ["10", "9"]) {
    const result = await inspectPendingFunding(usdc, 10, () => true, async () => "PENDING", async (type) => ({
      coinType: type, balance,
    }));
    assert.equal(result.state, balance === "10" ? "funded" : "shortfall");
    if (result.state === "shortfall") assert.equal(result.url, usdc.url);
  }
});
