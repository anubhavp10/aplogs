# Aplogs | Product decisions

## A paid order is missing

Riya is one of three engineers at an online store. Her server was down for 20 minutes. A customer paid, yet the warehouse has no order. Riya needs to find the payment, work out which other orders might be affected and get Fulfillment caught up without sending everything to Audit Log again.

Start with the order number. If there is a receipt, Riya can follow each delivery and see the response. If there is no receipt, she needs to check the provider’s delivery history. Aplogs can only recover events it received.

## Why the inbox starts with a destination

Providers behave differently after an outage. [Stripe](https://docs.stripe.com/webhooks#automatic-retries) retries live deliveries for up to three days. [Shopify](https://shopify.dev/docs/apps/build/webhooks/troubleshoot) retries up to eight times over four hours. [GitHub](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks) leaves failed deliveries for manual or scripted redelivery. Even a successful provider retry leaves a question. Which of the store’s two apps processed that order?

[Hookdeck](https://hookdeck.com/docs/retries) supports configurable retries and bulk retry after failures. [Svix](https://docs.svix.com/receiving/using-app-portal/replaying-messages) supports individual resends and endpoint recovery over a time window. Aplogs takes the destination as the starting point, then follows a specific group of orders from selection through recovery.

## What Riya sees

- **Inbox.** The inbox puts stopped deliveries first. Distinct order IDs and deliveries without an ID appear separately. A retry time gives Riya a reason to wait. A stale worker warning gives her a reason to check the relay before resending.
- **Event detail.** The same payload can have a successful Audit Log attempt and a failed Fulfillment attempt. Each timeline keeps its own HTTP status, timing and response preview. The lost-response scenario shows why a timeout can coexist with a completed write.
- **Recovery report.** Riya reviews one destination’s failed deliveries and confirms an exact selection. The report survives a reload, separates skipped rows from queued work and links back to attempts. Later failures stay outside that selection. A later recovery cannot rewrite an earlier run’s outcome.

A global “retry everything” button would repeat healthy deliveries. A live filter could silently add failures between preview and confirmation. A temporary success message would leave the next engineer guessing what happened after the tab closed. Those risks led to a fixed selection and a saved report.

## Design revisions

The inbox uses compact rows on laptops. Phone layouts stack labeled fields and keep long payloads scrollable inside the inspector. Pages of 25 deliveries limit the distance to the next control. System type keeps order IDs and statuses readable, with monospace for technical values. Text and symbols distinguish waiting, failure and acknowledgment alongside color. A visible focus outline helps keyboard users keep their place in the controls.

## How to judge recovery

In the [Railway run](tests/acceptance/railway.md), **100 failed deliveries represented 50 distinct orders**. Recovery acknowledged all 100 in 6.121 seconds. Each Audit Log delivery kept its single attempt. One order can produce several events, and some events lack an order ID. The count estimates potential impact. Confirming shipment requires evidence from the warehouse.

For the next usability test, give an engineer the missing order number and time how long it takes to identify the affected receiver and choose a safe action. Track unrelated deliveries retried, uncertain outcomes left uninvestigated and time to the last acknowledgment. The deployed run measured delivery behavior only.
