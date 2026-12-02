# Monthly cost

These are estimates for one personal Signal account on the Workers Paid plan, using the prices published on 30 November 2026. They are not a benchmark of this repo. Included allowances are account-wide, so an account that already runs other Workers or containers pays the overage rates below on top of what it already uses. A brand-new account that only runs this server pays the $5 Workers Paid minimum plus the small overages in the table.

## Prices used

| Product | What this server uses | Price | Source |
| --- | --- | --- | --- |
| Workers Paid | The MCP Worker, cron, and the plan minimum | $5 per month minimum. 10 million requests included, then $0.30 per million. No duration charge. 30 million CPU-ms included, then $0.02 per million CPU-ms. Workers themselves have no egress fee. | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Containers, `basic` | signal-cli. 1/4 vCPU, 1 GiB memory, 4 GB disk | Memory: 25 GiB-hours included, then $0.0000025 per GiB-second ($0.009 per GiB-hour). CPU: 375 vCPU-minutes included, then $0.000020 per vCPU-second. Disk: 200 GB-hours included, then $0.00000007 per GB-second ($0.000252 per GB-hour). Memory and disk are billed on the provisioned size for the whole time the instance is running, including the idle timeout. CPU is active use only. Billing stops when the instance sleeps. | [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/), [instance types](https://developers.cloudflare.com/containers/platform/limits/) |
| Container egress | Signal protocol traffic, attachments ignored | North America and Europe: 1 TB included, then $0.025 per GB. Oceania, Korea, and Taiwan: 500 GB included, then $0.05 per GB. Elsewhere: 500 GB included, then $0.04 per GB. | [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/) |
| Durable Objects | One SQLite object holds messages and the generation counter | 1 million requests included, then $0.15 per million. 400,000 GB-s included, then $12.50 per million GB-s, billed as 128 MB. SQLite: 25 billion rows read included, then $0.001 per million; 50 million rows written, then $1 per million; 5 GB-month included, then $0.20 per GB-month. A hibernating object is not billed for duration. | [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| R2 | Two encrypted state snapshots | 10 GB-month, 1 million Class A, and 10 million Class B included. Then $0.015 per GB-month, $4.50 per million Class A, $0.36 per million Class B. Egress is free. Deletes are free. | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| D1 | Not provisioned | Same row rates as Durable Object SQLite. Storage is 5 GB included, then $0.75 per GB-month. No egress fee. | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| Logs | Structured logs and traces, sampling rate 1 | Workers Logs on the Paid plan include 20 million events until 1 December 2026, then $0.60 per million. After that date, retention moves to [observability pricing](https://developers.cloudflare.com/observability/pricing/). This note does not guess those later rates. | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |

`lite` is 256 MiB and is too small for signal-cli. `basic` is the smallest type that fits the native binary this image ships. A JVM build may need `standard-1` (4 GiB). That is called out below because it changes the bill.

## Assumptions

- Region for egress is North America or Europe.
- The container is the native signal-cli 0.14.10 image, not a JVM.
- A cron wake that actually starts signal-cli costs about **135 seconds** of billed container time: roughly 45 seconds of work (process start, a Signal sync, and the encrypted snapshot) plus the default **90 second** idle timeout. The idle timeout is billed because the instance is still running. This 45 seconds is a conservative engineering estimate, not a measurement. The native process itself is expected to start faster than that; the rest is Signal and the snapshot.
- CPU per wake is about **8 vCPU-seconds**: the 1/4 vCPU is busy for part of startup, then the process is mostly waiting.
- The Worker cron is every 15 minutes. `RECEIVE_INTERVAL_MINUTES` (15, 30, or 60) skips the container start when the interval has not elapsed. A skipped tick does not bill container time.
- Reads (`list_chats`, `read_messages`, `search_messages`) do not start the container.
- Message text for one person, with attachments and stickers excluded, stays well under the Durable Object and R2 included storage.
- This server does not call `container.monitor()`. A pending `monitor()` can keep the Durable Object in memory for up to 15 minutes and is the easy way to turn the duration allowance into a real charge.

## Per wake, before the monthly allowances

Once the included memory, disk, and CPU are already used up, one 135-second wake on `basic` is about:

- Memory: 135 GiB-seconds × $0.0000025 = **$0.00034**
- Disk: 540 GB-seconds × $0.00000007 = **$0.00004**
- CPU: 8 vCPU-seconds × $0.000020 = **$0.00016**

The monthly totals below apply the included amounts once, so most of a light month is still inside the allowance.

| Receive interval | Wakes per month | Billed hours | Memory overage | Disk overage | CPU overage | Container total |
| --- | --- | --- | --- | --- | --- | --- |
| 15 minutes | 2,880 | 108 | $0.75 | $0.06 | $0.01 | about $0.82 |
| 30 minutes (the default) | 1,440 | 54 | $0.26 | under $0.01 | $0 | about $0.27 |
| 60 minutes | 720 | 27 | $0.02 | $0 | $0 | about $0.02 |

Workers requests, Worker CPU, Durable Object requests and duration, R2, and egress stay inside the included amounts at all three of these cadences. Personal Signal traffic without attachments is megabytes to a couple of gigabytes a month, against 1 TB of included North America / Europe egress.

## Scenarios

Interactive time assumes the session does not overlap a cron wake, except in the heavy row, where half of the interactive time is assumed to land inside a container that is already awake.

| Scenario | What it includes | Container | Everything else above the $5 minimum | **Monthly total** |
| --- | --- | --- | --- | --- |
| Light | Hourly receive, about 5 sessions of 3 minutes | about $0.02 | $0 | **about $5** |
| Typical | 30-minute receive, about 40 sessions of 3 minutes | about $0.29 | $0 | **about $5.30** |
| Heavy | 15-minute receive, about 150 sessions of 3 minutes, half overlapping a wake | about $0.88 | $0 | **about $5.90** |
| Left running | `basic` instance up all month. This is not how the server is configured. | about $8 at a light CPU load, about $20 if the 1/4 vCPU stays busy | $0 | **about $13 to $25** |

The $5 is the Workers Paid plan. Container, Durable Object, R2, and egress charges for light, typical, and heavy use sit on top of it and are well under a dollar. The figure that moves the bill is forgetting to let the container sleep.

## If the native binary is replaced with a JVM

The Dockerfile uses the Linux native build so cold start and RAM stay down. The JRE tarball plus a 21 JDK is the fallback, and it may need `standard-1` (4 GiB memory, 8 GB disk, 1/2 vCPU). Memory is billed on the provisioned size, so the same 108 hours at 4 GiB is about $4.96 of memory instead of $0.75, before a slower start lengthens each wake. A 15-minute JVM schedule can move the month from about $6 to roughly $10–$12 before interactive use. Measure it before switching instance type. Do not use `lite`.

## D1

Messages are stored in the SignalAccount Durable Object's SQLite, next to the generation counter, so a snapshot and the archive commit together. D1's row rates match Durable Object SQLite and this volume would stay inside the included rows, but D1 storage is $0.75 per GB-month after 5 GB instead of $0.20. This project does not create a D1 database. The cost of that choice at personal volume is $0 either way.

## Logs after 1 December 2026

A personal volume of cron ticks and tool calls is far under 20 million log events. Until 1 December 2026 that is inside the Workers Paid logs allowance. Starting the next day, query and retention pricing is whatever [Cloudflare observability pricing](https://developers.cloudflare.com/observability/pricing/) says then. Lower `head_sampling_rate` in `wrangler.jsonc` if that bill shows up. Do not log message bodies; this server does not.
