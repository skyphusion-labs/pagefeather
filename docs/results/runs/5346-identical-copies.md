## Six identical copies of one site on a cold front page (#5346)

Identical copies of a b-dosql site do not run at the same speed. The slowest of six copies took 60% to 71% longer than the fastest on a cold front page, and used 84% to 94% more CPU time. The same copies were slow again more than 4 hours later. A test on one copy measures that copy as much as the product.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Copies | Cloudflare (Workers Paid) | 2027-01-02 | 4.107.0 (the pin in `deploy/tools`, run by `deploy/wr`) | `runner.mjs run --page front --purpose trial`, 6 runs in each of two rounds, then `copies.py` | **The copies differ, and the difference lasts.** On the cold page, 13 or 14 of 15 pairs are more than 10% apart in round 1, and 11 to 13 of those are so again in round 2, with the same copy slower. Warm total time shows no lasting difference. |

### Method

Six sites from one build (`a326bec5596b-eb640f58b`) with the same settings: PHP and SQLite in one Durable Object, plain WordPress, no reader objects (this build has none), pack store off, log capture on. Round 1 ran from 06:10 to 06:34 UTC and round 2 from 10:45 to 11:09 UTC. Each copy was in two runs per round, with two different partners, one time first and one time second. The rules were written down before the first sample (`research/cold-start/README.md`, "Copy check before the pilot").

Each median below is from 6 samples of one copy in one round, except copy 2, quiet object, round 2, which has 5. That one sample did not join its logs. No request failed. No run was stopped or done again.

### Medians in ms, round 1 / round 2

| Copy | New isolate, total | New isolate, CPU | Quiet object, total | Quiet object, CPU | Warm, total | Warm, CPU |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 2,431 / 2,316 | 1,576 / 1,546 | 2,120 / 2,041 | 1,595 / 1,496 | 455 / 462 | 158 / 147 |
| 2 | 3,097 / 2,859 | 2,142 / 1,836 | 2,480 / 2,286 | 1,927 / 1,778 | 456 / 443 | 183 / 157 |
| 3 | 3,723 / 3,452 | 2,698 / 2,369 | 3,020 / 3,077 | 2,376 / 2,325 | 532 / 421 | 222 / 222 |
| 4 | 2,566 / 2,341 | 1,585 / 1,559 | 2,025 / 1,952 | 1,496 / 1,451 | 468 / 359 | 137 / 120 |
| 5 | 3,429 / 3,508 | 2,416 / 2,422 | 3,008 / 2,939 | 2,428 / 2,387 | 471 / 478 | 230 / 230 |
| 6 | 2,186 / 2,197 | 1,389 / 1,318 | 1,769 / 1,913 | 1,321 / 1,259 | 501 / 506 | 120 / 106 |

### Reading by the rules

| Number | Widest difference, round 1 / 2 | Pairs over 10%, round 1 / 2 | Over 10% again, same copy slower | Chance with random labels |
| --- | --- | --- | --- | --- |
| New isolate, total | 70% / 60% | 13 / 11 of 15 | 11 of 13 | 0.0001 |
| New isolate, CPU | 94% / 84% | 14 / 13 of 15 | 13 of 14 | 0.0001 |
| Quiet object, total | 71% / 61% | 13 / 11 of 15 | 11 of 13 | 0.0001 |
| Quiet object, CPU | 84% / 90% | 13 / 13 of 15 | 13 of 13 | 0.0001 |
| Warm, total | 17% / 41% | 5 / 8 of 15 | 1 of 5 | 0.46 |
| Warm, CPU | 91% / 117% | 14 / 13 of 15 | 13 of 14 | 0.0001 |

- **The copies differ** in all numbers but the warm total time.
- **The difference lasts.** No pair of the cold numbers turned around.
- The order from fast to slow is almost the same in both rounds: the rank correlation is 0.94 to 1.00 for the five numbers that differ.

### What it means for a method (worked out after the results)

This part was not in the rules. It is a rough estimate from six copies.

- **Different copies for each arm.** The copies spread so much that about 75 copies per arm are needed to see a 10% difference in total time, and about 14 to see a 25% difference (80% power, two-sided 5%). For cold CPU time the numbers are about 105 to 125, and about 19 to 23. Six copies give a weak view of the spread, so the true numbers can be less than half of these, or several times as large.
- **The same copies for both arms.** From round 1 to round 2 a copy changed by 10% or less in cold total time, and by 17% or less in cold CPU time. Two copies changed by more than 10% in CPU time on a new isolate. Each of these medians has only 6 samples. When each copy is compared with itself, its own speed falls out of the result. Then about 5 copies are enough to see a 10% difference in total time, and about 6 in CPU time, at the same number of samples. Two or three are not enough for that. This is for the cold page only.
- **Warm total time is less sure.** Copies 3 and 4 changed by 26% and 30% between the rounds. With 6 samples in each median, chance alone can do that. More warm samples are needed to know.
- **Go back to the first arm at the end.** On average over the copies, cold CPU time was 4% to 6% lower in round 2, and cold total time 1% to 4% lower. A change that all copies share does not fall out when a copy is compared with itself.
- **New versions of the same code did not change the order.** Each new-isolate sample came after an upload of the same code with a new nonce, 12 per copy. A deploy of other code was not tested.

### What it cannot show

- The cause. Different machine speeds fit the numbers, but nothing in the logs names the machine.
- How common a slow copy is. Six copies give only a rough view.
- If a copy keeps its speed for days, or after a deploy of other code.
- If a copy keeps its speed after its object moves. On copies 3 and 6 the process of round 1 was still there at the start of round 2.
- Anything about WooCommerce, other pages, other plans, or a site with its database outside the object.
- The speed that a visitor sees. All requests came from one place and entered through one Cloudflare location.

### Cleanup

The six sites were deleted. The lists of Workers, Durable Object namespaces, KV namespaces and R2 buckets are the same before and after, and the six addresses answer 404. The two temporary tokens were revoked.
