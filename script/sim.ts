/*
  ERC-4626-ish vault simulation with per-user principal accounts + yield bucket.
  - n users
  - x time steps
  - Each step: random deposits/withdrawals/idle + vault PnL
  - Withdrawals are satisfied from users principal or yield depending on withdrawalMode
*/

type UserId = number;

interface UserState {
    id: UserId;
    shares: number;           // user's share balance
    principal: number;        // user's principal account (assets deposited - principal portion withdrawn)
}

interface Action {
    type: "deposit" | "withdraw" | "idle";
    amount?: number;          // in asset units
}

class RNG {
    private state: number;
    constructor(seed = 123456789) { this.state = seed >>> 0; }
    // Mulberry32
    next(): number {
        let t = this.state += 0x6D2B79F5;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    range(min: number, max: number): number {
        return min + (max - min) * this.next();
    }
    choice<T>(arr: T[]): T {
        return arr[Math.floor(this.next() * arr.length)];
    }
}

type WithdrawalMode = "proportional" | "principalFirst";

class Vault4626Sim {
    users: UserState[];
    totalShares: number;
    totalAssets: number;
    rng: RNG;
    private yieldTracked: number;
    private withdrawalMode: WithdrawalMode;

    constructor(userCount = 5, seed = 42, options: { withdrawalMode?: WithdrawalMode } = {}) {
        this.users = Array.from({ length: userCount }, (_, i) => ({
            id: i,
            shares: 0,
            principal: 0,
        }));
        this.totalShares = 0;
        this.totalAssets = 0;
        this.rng = new RNG(seed);
        this.yieldTracked = 0;
        this.withdrawalMode = options.withdrawalMode ?? "proportional";
    }

    setWithdrawalMode(mode: WithdrawalMode) {
        this.withdrawalMode = mode;
    }

    // --- Core accounting helpers ---

    get exchangeRate(): number {
        if (this.totalShares === 0) return 1; // define 1:1 when empty
        return this.totalAssets / this.totalShares;
    }

    // “Yield account” is the system’s profit above total principal
    get yieldAccount(): number {
        const principalSum = this.users.reduce((s, u) => s + u.principal, 0);
        return Math.max(this.totalAssets - principalSum, 0);
    }

    get trackedYieldAccount(): number {
        return Math.max(this.yieldTracked, 0);
    }

    userAssetValue(u: UserState): number {
        if (this.totalShares === 0) return 0;
        return u.shares * this.exchangeRate;
    }

    // Mint shares per ERC-4626: shares = assets * totalShares / totalAssets (if supply > 0) else 1:1
    private previewDepositShares(assets: number): number {
        if (this.totalShares === 0 || this.totalAssets === 0) return assets;
        return (assets * this.totalShares) / this.totalAssets;
    }

    // Burn shares for a withdrawal of X assets at current rate: shares = X / rate
    private previewWithdrawShares(assets: number): number {
        if (this.totalShares === 0 || this.totalAssets === 0) return 0;
        return assets / this.exchangeRate;
    }

    // --- Actions ---

    deposit(u: UserState, assets: number) {
        if (assets <= 0) return;
        const shares = this.previewDepositShares(assets);

        // Update global state
        this.totalAssets += assets;
        this.totalShares += shares;

        // Update user
        u.shares += shares;
        u.principal += assets;
    }

    // Withdraw is satisfied by: reduce user's shares, reduce totalAssets,
    // reduce user's principal up to principal amount, remainder considered profit (i.e. reduces yield).
    withdraw(u: UserState, assetAmountRequested: number): number {
        const maxUserAssetValue = this.userAssetValue(u);
        const amount = Math.min(assetAmountRequested, maxUserAssetValue);
        if (amount <= 0) return 0;

        const sharesToBurn = this.previewWithdrawShares(amount);

        // Guard tiny rounding artifacts
        const sharesBurn = Math.min(sharesToBurn, u.shares);
        const assetsOut = sharesBurn * this.exchangeRate;

        // Update user first
        u.shares -= sharesBurn;

        const availablePrincipal = u.principal;
        const availableYield = Math.max(this.yieldTracked, 0);

        let principalPortion: number;
        let desiredYieldPortion: number;

        if (this.withdrawalMode === "principalFirst") {
            principalPortion = Math.min(assetsOut, availablePrincipal);
            desiredYieldPortion = Math.max(assetsOut - principalPortion, 0);
        } else {
            const principalShareOfValue =
                maxUserAssetValue > 0 && availablePrincipal > 0 ? assetsOut / maxUserAssetValue : 0;
            principalPortion = Math.min(availablePrincipal * principalShareOfValue, assetsOut, availablePrincipal);
            desiredYieldPortion = Math.max(assetsOut - principalPortion, 0);
        }

        let yieldPortion = Math.min(desiredYieldPortion, availableYield);
        let totalAllocated = principalPortion + yieldPortion;

        if (totalAllocated < assetsOut) {
            const shortfall = assetsOut - totalAllocated;
            const extraPrincipal = Math.min(shortfall, availablePrincipal - principalPortion);
            principalPortion += extraPrincipal;
            totalAllocated = principalPortion + yieldPortion;
        }

        const remainingGap = assetsOut - totalAllocated;
        if (remainingGap > 1e-6) {
            console.log(
                `Withdrawal shortfall: gap=${remainingGap} | withdraw=${assetsOut} | userValue=${maxUserAssetValue} | userPrincipal=${availablePrincipal} | yieldTracked=${this.yieldTracked}`,
            );
            process.exit(1);
        }

        u.principal = Math.max(availablePrincipal - principalPortion, 0);

        if (yieldPortion > 0) {
            console.log(`tapping into yield account: ${yieldPortion}`);
            this.yieldTracked = Math.max(this.yieldTracked - yieldPortion, 0);
        }
        // Reduce vault assets & shares
        this.totalShares -= sharesBurn;
        this.totalAssets -= assetsOut;

        return assetsOut;
    }

    // Apply a return r to totalAssets (can be negative)
    applyPnL(returnPct: number) {
        if (this.totalAssets <= 0) return;
        const preAssets = this.totalAssets;
        this.totalAssets *= (1 + returnPct);
        const delta = this.totalAssets - preAssets;
        if (delta !== 0) {
            this.yieldTracked = this.yieldTracked + delta;
        }
        // No direct changes to shares or principals here.
    }

    // --- Simulation scenario ---

    private randomAction(u: UserState, step: number): Action {
        // bias: more deposits early, mixed mid, some withdrawals later
        const r = this.rng.next();
        let type: Action["type"];
        if (r < 0.35) type = "deposit";
        else if (r < 0.63) type = "idle";
        else type = "withdraw";

        // Size heuristics
        let amount = 0;
        if (type === "deposit") {
            amount = Math.round(this.rng.range(50, 500)); // assets
            // Occasionally a bigger ticket
            if (this.rng.next() < 0.1) amount = Math.round(this.rng.range(600, 1200));
        } else if (type === "withdraw") {
            const userVal = this.userAssetValue(u);
            if (userVal <= 0) {
                type = "idle";
            } else {
                // withdraw up to 60% of current value
                amount = Math.max(0, Math.min(Math.round(this.rng.range(20, userVal * 0.6)), userVal));
            }
        }

        return { type, amount };
    }

    private randomReturn(step: number): number {
        // General range: -2% .. +5%
        // Early steps: smaller variance; later: larger dispersion.
        const base = this.rng.range(-0.01, 0.05);
        const volKick = step > 10 ? this.rng.range(-0.035, 0.01) : this.rng.range(-0.009, 0.005);
        return base + volKick;
    }

    run(steps = 20) {
        for (let t = 1; t <= steps; t++) {
            // 1) Users act
            for (const u of this.users) {
                const action = this.randomAction(u, t);
                if (action.type === "deposit" && action.amount! > 0) {
                    this.deposit(u, action.amount!);
                } else if (action.type === "withdraw" && action.amount! > 0) {
                    this.withdraw(u, action.amount!);
                }
                // idle => nothing
            }

            // 2) Vault PnL
            let r = this.randomReturn(t);

            // Force step 20 to end with exchange rate > 1.0
            // If we’re at the final step, ensure the *post-PnL* exchange rate ends > 1.0.
            if (t === steps) {
                const preRate = this.exchangeRate;
                // If empty or already >1, small positive nudge; else bump enough to push over 1 by ~+1-3%
                if (this.totalShares === 0) {
                    // nothing to do, but give a tiny positive to keep semantics
                    r = Math.max(r, 0.01);
                } else if (preRate <= 1.0) {
                    const targetRate = Math.max(1.01, 1.02 + this.rng.range(0, 0.02)); // aim a bit >1
                    // We want: (assets*(1+r))/shares >= targetRate => r >= targetRate/(assets/shares) - 1
                    const required = targetRate / preRate - 1;
                    r = Math.max(r, required);
                } else {
                    r = Math.max(r, 0.005); // nudge upward
                }
            }

            this.applyPnL(r);
            // After PnL, the yield bucket is implicit via getter.
        }
    }

    // --- Reporting ---

    report() {
        const rows = this.users.map(u => {
            const value = this.userAssetValue(u);
            const diff = u.principal - value;
            return {
                user: `User${u.id + 1}`,
                principal: round2(u.principal),
                shares: round4(u.shares),
                shareValueInAssets: round2(value),
                principalShareDiff: round2(diff),
            };
        });

        const aggregatePrincipal = round2(this.users.reduce((s, u) => s + u.principal, 0));
        const yieldDerived = round2(this.yieldAccount);
        const yieldTracked = round2(this.trackedYieldAccount);
        const diffSum = round2(this.users.reduce((s, u) => s + (u.principal - this.userAssetValue(u)), 0));
        const diffPositiveSum = round2(this.users.reduce((s, u) => {
            const diff = u.principal - this.userAssetValue(u);
            return diff > 0 ? s + diff : s;
        }, 0));
        const diffNegativeSum = round2(this.users.reduce((s, u) => {
            const diff = u.principal - this.userAssetValue(u);
            return diff < 0 ? s + diff : s;
        }, 0));

        const summary = {
            totalAssets: round2(this.totalAssets),
            totalShares: round4(this.totalShares),
            exchangeRate: round6(this.exchangeRate),
            aggregatePrincipal,
            yieldAccountDerived: yieldDerived,
            yieldAccountTracked: yieldTracked,
            yieldDiff: round2(yieldTracked - yieldDerived),
            principalPlusDerived: round2(aggregatePrincipal + yieldDerived),
            principalPlusTracked: round2(aggregatePrincipal + yieldTracked),
            principalShareDiffSum: diffSum,
            principalShareDiffPositiveSum: diffPositiveSum,
            principalShareDiffNegativeSum: diffNegativeSum,
        };

        return { rows, summary };
    }

    print() {
        const { rows, summary } = this.report();
        console.log("\n=== Per-User Balances ===");
        console.log(
            pad("User", 8),
            pad("Principal", 12),
            pad("Shares", 14),
            pad("Share Value (assets)", 22),
            pad("Diff (principal-value)", 28),
        );
        for (const r of rows) {
            console.log(
                pad(r.user, 8),
                pad(r.principal.toFixed(2), 12),
                pad(r.shares.toFixed(4), 14),
                pad(r.shareValueInAssets.toFixed(2), 22),
                pad(r.principalShareDiff.toFixed(2), 28),
            );
        }

        console.log("\n=== Vault Summary ===");
        console.log(`Total Assets:      ${summary.totalAssets.toFixed(2)}`);
        console.log(`Total Shares:      ${summary.totalShares.toFixed(4)}`);
        console.log(`Exchange Rate:     ${summary.exchangeRate.toFixed(6)} (assets per share)`);
        console.log(`Aggregate Principal: ${summary.aggregatePrincipal.toFixed(2)}`);
        console.log(`Yield (Derived):   ${summary.yieldAccountDerived.toFixed(2)}  (TotalAssets - SumPrincipal)`);
        console.log(`Yield (Tracked):   ${summary.yieldAccountTracked.toFixed(2)}  (PnL accrual model)`);
        console.log(`Yield Difference:  ${summary.yieldDiff.toFixed(2)}  (Tracked - Derived)`);
        console.log(`Principal + Yield (Derived): ${summary.principalPlusDerived.toFixed(2)}  (should ≈ Total Assets)`);
        console.log(`Principal + Yield (Tracked): ${summary.principalPlusTracked.toFixed(2)}`);
        console.log(`Sum of (Principal - Share Value): ${summary.principalShareDiffSum.toFixed(2)}`);
        console.log(`Sum of positive (Principal - Value): ${summary.principalShareDiffPositiveSum.toFixed(2)}  (principal surplus)`);
        console.log(`Sum of negative (Principal - Value): ${summary.principalShareDiffNegativeSum.toFixed(2)}  (principal shortfall)`);
    }
}

// --- tiny utils ---

function round2(x: number) { return Math.round(x * 100) / 100; }
function round4(x: number) { return Math.round(x * 10000) / 10000; }
function round6(x: number) { return Math.round(x * 1e6) / 1e6; }
function pad(s: string | number, n: number) {
    const str = String(s);
    return str.length >= n ? str : str + " ".repeat(n - str.length);
}

// --- main ---

function main() {
    const sim = new Vault4626Sim(30, /*seed*/ 3150, { withdrawalMode: "proportional" });
    sim.run(60);
    sim.print();
}

main();
