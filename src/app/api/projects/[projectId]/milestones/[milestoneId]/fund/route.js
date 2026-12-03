import { requireRole } from "@/lib/permissions";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { authOptions } from "@/lib/auth";
import { fundMilestone } from "@/services/funding.service";

// Retired in S4.7A. This route used to fund a milestone and unlock work with no
// verified payment. It now keeps only its authentication, role and ownership
// checks and always answers 410; it never writes a funding or payment record.
// All funding must go through /payment -> /payment/sandbox -> /payment/verify.
export async function POST(request, { params }) {
  const session = await getServerSession(authOptions);

  const permission = requireRole(session, ["CLIENT"]);
  if (!permission.allowed) {
    return NextResponse.json({ success: false, message: permission.message }, { status: permission.status });
  }

  const { projectId, milestoneId } = await params;

  const result = await fundMilestone(session.user.id, projectId, milestoneId);

  return NextResponse.json(result, {
    status: result.status,
  });
}