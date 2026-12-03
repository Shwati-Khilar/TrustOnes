import { NextResponse } from "next/server";
import { handlePaymentWebhook } from "@/services/payment-webhook.service";

// Provider webhooks are authenticated by their signature over the raw body, not by
// a user session, so this route is outside the authenticated portal paths.
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 100000;

export async function POST(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) {
    return NextResponse.json(
      { success: false, status: 413, code: "WEBHOOK_TOO_LARGE", message: "The webhook body is too large." },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  const rawBody = await request.text();
  const headers = Object.fromEntries(
    [...request.headers.entries()].map(([name, value]) => [name.toLowerCase(), value])
  );

  const result = await handlePaymentWebhook(rawBody, headers);

  return NextResponse.json(result, {
    status: result.status,
    headers: { "Cache-Control": "no-store" },
  });
}
