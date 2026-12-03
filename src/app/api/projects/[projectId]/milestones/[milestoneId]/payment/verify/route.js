import { requireRole } from "@/lib/permissions";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { authOptions } from "@/lib/auth";
import { verifyMilestonePayment } from "@/services/payment-verification.service";

// Sandbox verification. The provider attests the payment; the browser response is
// only a claim that has to pass signature and provider checks before funding.
export async function POST(request, { params }) {
  const session = await getServerSession(authOptions);

  const permission = requireRole(session, ["CLIENT"]);
  if (!permission.allowed) {
    return NextResponse.json({ success: false, message: permission.message }, { status: permission.status });
  }

  const { projectId, milestoneId } = await params;

  let body;
  try {
    body = await request.json();
  } catch {
    body = null;
  }

  const result = await verifyMilestonePayment(
    session.user.id,
    projectId,
    milestoneId,
    body
  );

  return NextResponse.json(result, { status: result.status });
}
