# Performance and reproducibility

The comparison uses revision `732436b6f3e40861d22ccd61f0a232ac6b4eadfa` as the baseline, the same installed packages on both sides, and Node.js 22.23.4 on macOS ARM64. Each side ran in three fresh processes with alternating order. The tables report medians for each metric. The same hardware can give different results under load.

## Chat replay

The [DISCO v2 dataset](https://zenodo.org/records/5909202) by Muthu Subash et al. supplied the message timing, participant distribution and lengths. Of 205,861 messages in Python General in October 2020, the shortest contiguous window of 4,096 messages spanned 33,139,240 ms and involved 220 participants. Median length was 31 UTF-16 units and the 95th percentile was 149.

The converter emits relative time, an integer participant index and length capped at 2,000. The replay generates replacement text and IDs, advances the clock without waiting, and drains the event loop after each message. It uses the bot's event dispatcher, feature catalog and fresh on-disk SQLite databases in WAL mode. Discord calls use local fixtures. These are processing costs for one trace, with no gateway delay, REST latency or live server traffic.

The configured run adds 1,000 highlights, 20 deletion filters, 20 responders and 10 role-gated workflows. All participants opt into XP. The replacement text deliberately misses the rules, measuring the cost of rejecting irrelevant traffic. Both versions counted every message and awarded the same 28,875 XP, checked per participant. Separate tests cover actual matches and changes to permissions and consent.

| Configured replay | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| Elapsed time | 11,245 ms | 1,649 ms | 85.3% |
| CPU time, user and system | 9,556 ms | 1,518 ms | 84.1% |
| 95th percentile per message | 5.080 ms | 0.713 ms | 86.0% |
| Process RSS at phase end | 245.4 MiB | 123.4 MiB | 49.7% |
| Database after checkpoint | 1,847,296 B | 898,048 B | 51.4% |
| SQL prepare calls during dispatch | 177,315 | 14 | 99.992% |
| Member fetch calls during dispatch | 40,960 | 0 | 100% |

RSS includes the runtime, fixtures and previous phases. It is a snapshot, so peak and steady-state usage can differ. Member calls are counted at the SDK boundary. A matching rule still fetches current roles and permissions. Total network traffic also depends on the gateway and other features.

## Other paired measurements

| Work per run | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Build the client without login | 1,096 ms | 646 ms | 1.70× |
| 4,096 messages with default settings | 1,882 ms | 1,376 ms | 1.37× |
| 4,096 messages with configured rules and XP | 11,245 ms | 1,649 ms | 6.82× |
| 100 voice XP checks, 128 members, 32 rules | 2,140 ms | 151 ms | 14.12× |
| 100 idle checks over 20,000 ended giveaways and 20,000 finished party games | 699.7 ms | 2.15 ms | 325.76× |
| 300 rank queries among 50,000 members | 773 ms | 231 ms | 3.35× |
| 1,600 help page serializations across eight queries | 1,361 ms | 387 ms | 3.52× |
| 100 copies of the same empty Wordle board after first render | 472.4 ms | 0.738 ms | 640.04× |
| 100 redraws of a board with two guesses | 516 ms | 408 ms | 1.26× |

The idle check covers the party and engagement schedulers and asserts zero database changes. Voice XP produced 6,400 grants. The help output digest matched across all runs. Empty boards are cached under at most two titles. Played boards are always redrawn. One reusable drawing surface is cleared after encoding. Optional libraries and the dictionary load on first use, so some startup cost moves to the first request. A [fallback font](../src/fonts/README.md) adds 232,840 bytes to disk and loads when a host has no system fonts.

## Focused fixtures

These are separate measurements, one invocation per revision. The member tool uses seven batches of 15 messages after warmup. Times exclude network waits.

- **Highlights.** With 50,000 subscriptions and 5,000 away users, a warm miss went from 50.496 to 0.035 ms per message and a match with 20 recipients went from 56.195 to 0.263 ms. Each recipient still required fresh channel and member checks. Building the index increased the cost of the first miss from **74.206 to 144.315 ms**. Changes to subscriptions invalidate that index. Above 50,000 rows or 4,194,304 combined UTF-16 units, the matcher streams the rows to bound retained memory.
- **Activity.** Recording 10,000 messages reduced the checkpointed file from 1,372,160 to 932,864 bytes. Replaying the same IDs added no counts or log bytes. The write-ahead log grew by 176,397,832 versus 54,127,136 bytes on first delivery. Automatic checkpoints were disabled only in this fixture to measure log growth. Both used FULL synchronization. The fixture measures logical log volume. Physical SSD writes vary by file system.
- **Feeds.** Forty subscriptions, eight polls and one changed post per source produced 40 deliveries in every case. For ten sources shared four ways within polling batches, requests fell from 320 to 80. With ETags the HTTP bodies fell from 18,272,120 to 1,142,030 bytes (93.75% less). Without validators they fell to 4,568,030 bytes. With 40 distinct sources and ETags, requests stayed at 320 and bodies fell to 4,568,120 bytes. Mock body lengths exclude headers, transport and compression. The reader revalidates each poll and bounds its response cache to 128 entries and a 16 MiB payload budget. It keeps channel delivery state separate.
- **Dashboard.** The public stylesheet is 4,205 bytes or 1,587 bytes with gzip. Only the matching versioned URL has immutable caching. Authenticated HTML remains uncached.

## Database upgrades

Existing databases keep their page size. Startup migrates activity deduplication keys and replaces several broad indexes with smaller ones inside the schema transaction. Keep a backup and enough free space for the migration. SQLite can reuse freed pages without shrinking the file. The storage results above use new databases.

New files use 1,024-byte pages. Comparing 512, 1,024, 2,048 and 4,096 bytes on 3,000 activity writes, moving from 4,096 to 1,024 reduced WAL volume from 54,400,512 to 16,166,480 bytes. At 512 bytes the WAL was smaller again, but the checkpointed file saved only another 3,584 bytes and larger records have less space per page. The bot preserves SQLite durability settings and history.

## Reproduce

Run from the repository root after `npm ci`. These commands use local fixtures and temporary databases. No Discord token is required.

```sh
npm test
npm run register -- --dry-run
npm run bench
node scripts/bench-activity.js
node scripts/bench-members.js
node scripts/bench-feeds.js
```

For a paired run, extract a trusted baseline into a temporary directory. The default generated input has 4,096 messages and 220 participants. To use the published trace, download `DISCO.zip` from the [dataset record](https://zenodo.org/records/5909202) and run the optional conversion before the comparison.

```sh
base=$(mktemp -d)
git archive 732436b6f3e40861d22ccd61f0a232ac6b4eadfa | tar -xf - -C "$base"
ln -s "$PWD/node_modules" "$base/node_modules"

# Optional, for the recorded workload
unzip -p DISCO.zip data/pythongeneral/Oct2020/pythongeneralOct2020.xml \
  | node scripts/chat-trace.js > "$base/trace.json"
export ZETA_TRACE="$base/trace.json"

ZETA_BENCH_ROOT="$base" npm run --silent bench:compare > "$base/comparison.json"
```

The three focused scripts also accept `ZETA_BENCH_ROOT`. Set `ZETA_BENCH_ROUNDS` to an odd number of at least three for longer paired runs. The comparison checks results first and exits unsuccessfully for increases above 5% in database size, output bytes, member lookups or statement preparations, or above 25% in CPU time when the baseline took at least 50 ms of CPU. Inspect the JSON for individual runs, wall times, RSS and any flagged measurements. Unit tests separately enforce work counts, query plans, migration safety, cache invalidation and delivery behavior without timing thresholds.
