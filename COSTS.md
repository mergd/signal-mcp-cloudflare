# What this costs

Rough monthly bill for one self-hosted server, using Cloudflare's published rates on 30 November 2026. This is an estimate. Rounding, region, and how long signal-cli actually takes to start will move it.

Prices below are from:

- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) — Workers Paid is **$5/month**. Includes 10 million requests and 30 million CPU-ms, then $0.30 per extra million requests and $0.02 per extra million CPU-ms. Worker duration is not billed. Worker egress is free. Cron invocations that run at least hourly are allowed 15 minutes of CPU; shorter crons use the normal per-invocation cap. This Worker sets `limits.cpu_ms` to 60,000.
- [Workers Logs](https://developers.cloudflare.com/workers/platform/pricing/#workers-logs) — 20 million events included, then $0.60 per million, retained 7 days. The same page says that on **1 December 2026** Workers Logs switch to Cloudflare Observability pricing. The table uses the rate published for November 2026. A single user does not get near 20 million events either way.
- [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/) — billed per 10 ms while the instance is running. Included on Workers Paid: **25 GiB-hours** memory, **375 vCPU-minutes** (22,500 vCPU-seconds), **200 GB-hours** disk. After that: **$0.0000025 per GiB-second** ($0.009 per GiB-hour), **$0.000020 per vCPU-second** ($0.072 per vCPU-hour), **$0.00000007 per GB-second** ($0.000252 per GB-hour). Memory and disk are billed on the provisioned size for the whole time the instance is up. CPU is billed on active use only.
- [Container instance types](https://developers.cloudflare.com/containers/platform/pricing/#instance-types) — `lite` is 1/16 vCPU, 256 MiB, 2 GB disk. **`basic` (what this repo selects) is 1/4 vCPU, 1 GiB, 4 GB disk.** `standard-1` is 1/2 vCPU, 4 GiB, 8 GB disk. `dev` is an alias of `lite` and is the schema default, which is why `instance_type` is set explicitly.
- [Container egress](https://developers.cloudflare.com/containers/platform/pricing/#network-egress) — $0.025/GB in North America and Europe after 1 TB, $0.05/GB in Oceania, Korea, and Taiwan after 500 GB, $0.04/GB elsewhere after 500 GB. Signal traffic for one account is megabytes. Egress is **$0**.
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) — 1 million requests included, then $0.15 per million. Duration is 400,000 GB-s included, then $12.50 per million GB-s, billed as 128 MB for the whole time the object is active and not hibernating. SQLite row rates match D1 (25 billion reads and 50 million writes included). Stored data is 5 GB-month included, then $0.20 per GB-month. The docs still describe SQLite storage billing as starting 7 January 2026; either way this server stores kilobytes of pointer and session state, under 5 GB.
- [R2 pricing](https://developers.cloudflare.com/r2/pricing/) — 10 GB-month, 1 million Class A, and 10 million Class B included. Then $0.015 per GB-month, $4.50 per million Class A, $0.36 per million Class B. Egress is free. Deletes are free. A 1.1 GB-month is billed as 2 GB; the Signal state here is tens of megabytes, so it stays inside 10 GB.
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) — 25 billion row reads included, then $0.001 per million. 50 million row writes included, then $1 per million. 5 GB included, then $0.75 per GB-month. No egress charge.

Pending I/O keeps a Durable Object in memory for up to 15 minutes. The container object does not call `monitor()` for that reason. Duration is modeled as the ~20 seconds a sync or send actually runs, at 128 MB: about 2.56 GB-s per wake. Thousands of wakes stay inside 400,000 GB-s.

## Assumptions

A 30-day month. One account. Image is the **native** signal-cli build on a **`basic`** instance unless a row says otherwise.

Each container wake is assumed to be **20 seconds of work** (process start, receive, snapshot) plus the **60 second** inactivity timeout, so the instance exists for **80 seconds**. Active CPU is assumed at **4 vCPU-seconds** per wake: the 1/4 vCPU is not pegged for the whole 20 seconds. Memory billed per wake is `1 GiB × 80 s = 80 GiB-seconds`. Disk is `4 GB × 80 s = 320 GB-seconds`.

The cron trigger fires every 15 minutes (2,880 Worker invocations per month; those are inside the 10 million request allotment). The container starts on that cron only when an account is linked and `SYNC_INTERVAL_MINUTES` has elapsed. The default is 30 minutes, which is **1,440 container wakes** if you never call a tool. A quiet sync that returns early still pays the 60 second sleep. The 20 second busy figure is intentionally a bit high so a slow native start does not make the table look cheaper than it is.

Interactive tool calls that happen while a cron wake is already up do not start a second instance (`max_instances` is 1). Overlap is stated per scenario.

JVM rows use the same `basic` size but assume **70 seconds** of cold start and receive plus 60 seconds of sleep (**130 seconds** up) and **15.5 vCPU-seconds** of active CPU. `lite` is not in the table: 256 MiB is not enough for signal-cli. `standard-1` (4 GiB) is only there to show what a larger JVM instance does to the memory line.

R2, D1, Durable Object requests, Durable Object duration, Worker requests, Worker CPU, logs, and egress are **$0** in every scenario below. A sync does two Class A puts and two Class B reads (upload, read-back, and the same again is still a few thousand operations a month). Stored state is well under 10 GB even with three retained generations. D1 for one person's messages does not approach 50 million writes or 5 GB.

If the account is already paying Workers Paid for something else, the incremental cost is the overage column, not the $5.

## Cron only

No interactive tool calls. Native on `basic`, 80 seconds per wake.

| Interval | Wakes | Memory | Disk | CPU | Overage | Bill |
| --- | --- | --- | --- | --- | --- | --- |
| 15 min | 2,880 | 64.0 GiB-h (39.0 over) | 256 GB-h (56 over) | 11,520 vCPU-s | $0.37 | **$5.37** |
| 30 min (default) | 1,440 | 32.0 GiB-h (7.0 over) | 128 GB-h | 5,760 vCPU-s | $0.06 | **$5.06** |
| 60 min | 720 | 16.0 GiB-h | 64 GB-h | 2,880 vCPU-s | $0 | **$5.00** |

Memory overage is `(GiB-hours − 25) × $0.009`. Disk overage is `(GB-hours − 200) × $0.000252`. CPU overage is `(vCPU-seconds − 22,500) × $0.000020`. Fifteen-minute math: memory `$0.351`, disk `$0.014`, CPU `$0`.

JVM on `basic`, same intervals, 130 seconds and 15.5 vCPU-seconds per wake:

| Interval | Memory | Disk | CPU | Overage | Bill |
| --- | --- | --- | --- | --- | --- |
| 15 min | 104.0 GiB-h | 416 GB-h | 44,640 vCPU-s | $1.21 | **$6.21** |
| 60 min | 26.0 GiB-h | 104 GB-h | 11,160 vCPU-s | $0.01 | **$5.01** |

`standard-1` at 4 GiB, JVM, 15-minute cron: memory alone is `4 × 104 = 416 GiB-hours`, about `$3.52` over the included 25, before disk and CPU. That is the wrong instance for this workload.

## Light, typical, heavy

Native, `basic`, default 30-minute cron, plus interactive wakes. The bill includes the $5 plan.

| Scenario | How the wakes add up | Container overage | Monthly bill | If you already pay for Workers |
| --- | --- | --- | --- | --- |
| Light | 1,440 cron + 150 interactive, no overlap (1,590) | $0.09 memory | **$5.09** | **$0.09** |
| Typical | 1,440 cron + 600 interactive, half of them landing on a cron wake (1,740) | $0.12 memory | **$5.12** | **$0.12** |
| Heavy | Container held awake 4 hours a day, plus a 30-minute cron for the other 20 hours | $1.19 | **$6.19** | **$1.19** |

Light memory is `1,590 × 80 / 3600 = 35.33 GiB-hours`. Typical is `1,740 × 80 / 3600 = 38.67 GiB-hours`. Disk and CPU stay inside the allotments (typical CPU is 6,960 vCPU-seconds).

If the typical 600 interactive wakes do **not** overlap the cron, that is 2,040 wakes, 45.3 GiB-hours, about **$5.18**.

Heavy uptime is `4 hours × 30 days = 120 hours`, plus `20 × 2 × 30 = 1,200` night wakes × 80 seconds = 26.67 hours. Total 146.67 GiB-hours (`$1.10` memory) and 586.7 GB-hours (`$0.10` disk). CPU stays included if the awake window is only about 15% busy on a 1/4 vCPU. A day spent pegging the core, or a JVM cold start on every one of those hours, is the case that crosses the 22,500 vCPU-second allotment.

Leaving the container up **12 hours a day** (no extra cron) is about 360 GiB-hours and 1,440 GB-hours: roughly **$3.02** memory and **$0.31** disk, **$8.33** before any CPU overage. Sleep is the cost control. The 60 second timeout is the other one: every wake pays it, including a sync that had nothing new.

Linking is not in the table. One QR session holds the `basic` instance for up to 8 minutes, on the order of $0.01 of memory, once.
