import { accountEndpoint } from "@/lib/account-api";
import { actOnPlanVersion, getPlanVersion } from "@/services/milestone-plan.service";

export const GET = accountEndpoint(["CLIENT", "FREELANCER"], getPlanVersion, { query: true });
export const PATCH = accountEndpoint(["CLIENT", "FREELANCER"], actOnPlanVersion, { body: true });
