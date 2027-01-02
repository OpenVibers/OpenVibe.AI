# Deep research follow-up: live price and operations checks

Checked 2026-12-19. This is a small current-source follow-up to section 10 of
`OpenVibe_Compute_Exchange_Plan_2026-10-30.md`; it does not refresh every offer
in the original research set. Prices below are vendor-published list prices,
not quotes, account-specific offers, or proof of availability to OpenVibe.

## Current checks

| Area | Current evidence | Result and gap |
|---|---|---|
| Managed browser | Browser Use's [pricing page](https://browser-use.com/pricing) lists cloud browsers at **$0.06/browser-hour**, managed home-IP proxy at **$5/GB**, and proxy-off traffic at **$0.20/GB**. Its [Dec 8 changelog](https://browser-use.com/changelog/8-12-2026) confirms per-minute billing with a one-minute minimum. | The October plan's $0.02 browser-hour and $5/GB proxy figures are stale for Browser Use. Compare on total runtime plus traffic; the new published runtime rate is 3x the old figure. No account-specific discount or consumption was checked. |
| Dedicated auction supply | Hetzner's [live Server Auction](https://www.hetzner.com/SB/) page returned **116 listings** at check time. Its [AX42 product page](https://www.hetzner.com/dedicated-rootserver/ax42/) describes Ryzen 7 PRO 8700GE, 64 GB ECC, 2x512 GB NVMe, 1 Gbit/s guaranteed, unlimited traffic, and locations HEL1/FSN1. | The current auction capture did not expose a dependable AX42 auction price or an AX42 listing. The old €46 auction figure and the old 369-server supply count remain unverified; do not use them for a purchase or capacity forecast. |
| Production service health | Read-only SSH `systemctl is-active` checks on `openvibe-ovh` returned `active` for `openvibe-host.service`, `openvibe-ai.service`, and `openvibe-exchange.service`. | This confirms unit state only; it does not establish latency, capacity, alert delivery, or provider offer availability. No secrets or customer data were read. |

## Open price and terms checks

- The GPU source snapshot in [GPU supply readiness (PR #952)](https://github.com/OpenVibers/OpenVibe.AI/pull/952) remains a dated market-cache snapshot, not a new quote. Recheck exact provider offers, regions, minimum runtimes, storage/network add-ons, and taxes before any procurement decision.
- The historical model-token prices, free-tier quotas, uncensored-provider prices, proxy vendors beyond Browser Use, TTS rates, and resale/sharing terms were not independently revalidated in this pass. Treat all as research leads, not current router inputs or legal conclusions.
- Hetzner auction inventory and prices are volatile and the rendered listing page is not sufficient evidence for a specific AX42 offer. A human-visible listing or a supported live API/export is needed to close that row.

No billing account was opened and no paid action was taken. This report makes no spend, provider-selection, resale, or licensing decision.
