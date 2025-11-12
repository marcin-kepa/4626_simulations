# 4626 simulations

ERC-4626-ish vault simulation with per-user principal accounts + yield bucket.

ts-node ./script/sim.ts

hardcoded config:

```
function main() {
    const sim = new Vault4626Sim(30, /*seed*/ 2137);
    sim.run(60);
    sim.print();
}
```