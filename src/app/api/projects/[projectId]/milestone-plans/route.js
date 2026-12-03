import { accountEndpoint } from "@/lib/account-api";
import { createPlanVersion, listPlanVersions } from "@/services/milestone-plan.service";

export const GET = accountEndpoint(["CLIENT", "FREELANCER"], listPlanVersions, { query: true });
export const POST = accountEndpoint(["CLIENT", "FREELANCER"], createPlanVersion, {
  body: true,
  status: 201,
  message: "Milestone plan version created.",
});
