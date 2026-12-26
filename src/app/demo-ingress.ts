export interface Sample {
  eventId: string;
  orderId: string;
  body: string;
}

export interface Submission extends Sample {
  status: number;
  receiptId?: string;
  deliveries?: number;
}

export function samples(size: 1 | 100): Sample[] {
  const batch = crypto.randomUUID();
  return Array.from({ length: size }, (_, index) => {
    const orderId = `order-${batch.slice(-12)}-${String(index + 1).padStart(3, "0")}`;
    return {
      eventId: `demo-${batch}-${index + 1}`,
      orderId,
      body: JSON.stringify({ type: "payment.succeeded", order_id: orderId }),
    };
  });
}

async function submit(url: string, sourceId: string, sample: Sample): Promise<Submission> {
  let status = 0;
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "X-Aplogs-Demo": "1",
        "Content-Type": "application/json",
        "X-Event-Id": sample.eventId,
      },
      body: sample.body,
    });
    status = response.status;
    if (status === 200 || status === 202) {
      const data = await response.json();
      if (data.eventId === sample.eventId && data.sourceId === sourceId &&
          typeof data.receiptId === "string" && data.receiptId && Array.isArray(data.deliveries)) {
        return { ...sample, status, receiptId: data.receiptId, deliveries: data.deliveries.length };
      }
    }
  } catch {
    // A lost reply can follow a commit. Keep the exact bytes and ID for the next try.
  }
  return { ...sample, status };
}

export async function sendSamples(
  url: string,
  sourceId: string,
  pending: Sample[],
  onResult: (result: Submission) => void,
) {
  let cursor = 0;
  async function sendNext() {
    while (cursor < pending.length) {
      const sample = pending[cursor++];
      onResult(await submit(url, sourceId, sample));
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, sendNext));
}

export function requestExample(url: string, sample: Sample) {
  return [
    `curl '${url}'`,
    '  -H "Authorization: Bearer $APLOGS_KEY"',
    `  -H 'Content-Type: application/json'`,
    `  -H 'X-Event-Id: ${sample.eventId}'`,
    `  --data-raw '${sample.body}'`,
  ].join(" \\\n");
}
