# GPU supplier quotes and enabled-supply check

**Read-only production snapshot:** 2026-12-19 09:41:46 UTC, from AI's `ov_ai` database. The AI systemd unit was active. The query ran in a read-only transaction with a 10-second statement timeout and selected public market rows, provider status/counts, non-secret supply-policy flags, and grouped instance counts only. It did not select credentials, customer data, instance IDs, endpoints, or provider error strings.

## Lowest current public quote by requested GPU tier

USD per GPU-hour. These are public market quotes cached by AI's GPU price reader, not supply reservations or proof that OpenVibe can launch a card.

| GPU tier | Lowest on-demand quote | Lowest spot / interruptible quote | Source terms |
| --- | --- | --- | --- |
| RTX 3090 24 GB | $0.1022, Vast, Brazil | $0.0560, Vast, Singapore | Vast on-demand total includes offer storage; spot is a minimum bid with storage billed separately. |
| RTX 4090 24 GB | $0.0766, Vast, Texas | $0.0533, Vast, Texas | Same Vast terms; market hosts and locations can change. |
| RTX 5090 32 GB | $0.4615, Vast, Hong Kong | $0.1790, Vast, Texas | Same Vast terms; market hosts and locations can change. |
| A100 80 GB | $0.7444, Vast, Wyoming | $0.1333, Vast, United Kingdom | Same Vast terms; market hosts and locations can change. |
| H100 80 GB | $1.7356, Vast, Washington | $0.4400, Vast, Czechia | Same Vast terms; market hosts and locations can change. |
| H200 141 GB | $5.2900, RunPod, region not stated | $0.5000, Vast, Czechia | RunPod's reader labels its on-demand row Secure Cloud; Vast spot is a minimum bid with storage billed separately. |

All 23 stored price rows in the snapshot were observed at 09:41:46 UTC on 2026-12-19. The report stores the lowest row per provider, tier, and kind; these numbers are market floors, not representative averages, capacity guarantees, or owner-approved purchase prices.

## Reader health and enabled supply

| Public reader | Status | Matching rows | Meaning |
| --- | --- | ---: | --- |
| Vast | OK | 11 | Public on-demand and spot marketplace offers were parsed. |
| RunPod | OK | 6 | Public Secure/Community on-demand rates were parsed; this is not a spot quote. |
| RunPod Serverless | OK | 0 | Reader returned no matching GPU-tier prices in this snapshot. |
| Salad | OK | 6 | High (not preempted by other workloads) and Lowest (most interruptible) tiers were parsed. |
| Thunder | OK | 2 | Two public market rows were parsed. |
| CloudRift | OK | 0 | No matching rows; H100/H200 are quoted on request. |
| TensorDock | OK | 0 | No matching rows from its published “from” price page. |
| Shadeform | Failed | 0 | No successful current read; a quote is not established. |
| Verda | Failed | 0 | No successful current read; a quote is not established. |

The stored `gpu_supply_policy` has one provider row: Vast is explicitly `enabled=false`. There is no saved global policy row; the code default for `quote_only` is `true`, but the production runtime setting was not read. No grouped rows came back from `gpu_instances`, meaning no provisioned GPU instances were present in the database snapshot. No provider-key presence was queried. Other providers' effective enablement can depend on whether a key exists, so this snapshot does not claim they are disabled.

**Conclusion:** there are fresh public quotes across all six requested GPU tiers, but the snapshot proves **zero currently running provisioned GPU instances** and does not establish that every quoted supplier is enabled or launchable. A market quote must not be presented as OpenVibe supply.

## Owner decision

The GPU provisioner documentation says it stays off until an owner sets the marketplace key, monthly cap, and a bound on extra storage/network costs. Recommendation: keep paid GPU supply quote-only and disabled until the owner approves those limits and chooses which provider accounts and tiers to enable. The failed Shadeform/Verda reads should be refreshed before their prices are cited. No rental, launch, stop, key check, or policy change was made.

## Recheck

The production market reader is due-based (six-hour default). Repeat this read-only matrix after a successful refresh, and include source status and observation time with each price. Do not expose the provider's error strings or keys in the report.
