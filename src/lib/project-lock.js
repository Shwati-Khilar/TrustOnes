import { AccountInputError } from "./account-api";

// Serializes every state change that depends on a project row. Callers must run this
// inside the transaction that performs the write, before reading project status.
export async function lockProject(tx, id) {
  await tx.$queryRaw`SELECT id FROM projects WHERE id=${id} FOR UPDATE`;
  const project = await tx.project.findUnique({ where: { id } });
  if (!project) throw new AccountInputError("Project unavailable.", 404);
  return project;
}
