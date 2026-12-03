import { requireRole } from "@/lib/permissions";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { authOptions } from "@/lib/auth";
import { initiateMilestonePayment } from "@/services/payment.service";

// Sandbox checkout: creates a test-mode provider order for an eligible milestone.
// It never marks the milestone funded and never touches real money.
export async function POST(request, { params }) {
  const session = await getServerSession(authOptions);

  const permission = requireRole(session, ["CLIENT"]);
  if (!permission.allowed) {
    return NextResponse.json({ success: false, message: permission.message }, { status: permission.status });
  }

  const { projectId, milestoneId } = await params;
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || undefined;

  const result = await initiateMilestonePayment(
    session.user.id,
    projectId,
    milestoneId,
    { idempotencyKey }
  );

  return NextResponse.json(result, {
    status: result.status,
  });
}
