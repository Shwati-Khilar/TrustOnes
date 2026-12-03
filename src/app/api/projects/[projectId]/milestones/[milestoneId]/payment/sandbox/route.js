import { requireRole } from "@/lib/permissions";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { authOptions } from "@/lib/auth";
import { issueSandboxPayment } from "@/services/payment-verification.service";

// Sandbox only: returns a signed provider receipt for the milestone's existing
// order. It does not fund anything; the receipt still has to be verified.
export async function POST(request, { params }) {
  const session = await getServerSession(authOptions);

  const permission = requireRole(session, ["CLIENT"]);
  if (!permission.allowed) {
    return NextResponse.json({ success: false, message: permission.message }, { status: permission.status });
  }

  const { projectId, milestoneId } = await params;

  const result = await issueSandboxPayment(
    session.user.id,
    projectId,
    milestoneId
  );

  return NextResponse.json(result, { status: result.status });
}
