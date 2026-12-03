"use client";

import { use, useEffect, useState } from "react";
import ProjectOverview from "@/components/client/project/ProjectOverview";
import MilestonePlanPanel from "@/components/deal-room/MilestonePlanPanel";
import { projectDate } from "@/lib/project-presentation";
import { milestoneStatusLabel } from "@/lib/milestone-status";

import CreateMilestoneModal from "@/components/client/project/CreateMilestoneModel";
import EditMilestonesModel from "@/components/client/project/EditMilestonesModel";
import MilestoneFundingPanel from "@/components/client/project/MilestoneFundingPanel";


export default function ProjectDetailsPage({ params }) {
  const { projectId } = use(params);


  // Project state
  const [project, setProject] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Cancel project state
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState("");

  // Milestone state
  const [milestones, setMilestones] = useState([]);
  const [milestonesLoading, setMilestonesLoading] =
    useState(true);

  const [milestonesError, setMilestonesError] =
    useState("");

  // Create milestone modal
  const [showCreateMilestone, setShowCreateMilestone] =
    useState(false);

  const [editingMilestone, setEditingMilestone] = useState(null);

  // Milestone plan state, reported by the shared plan panel.
  const [planState, setPlanState] = useState({ hasAcknowledged: false });

  // Incremented when a plan acknowledgement materializes milestones.
  const [milestoneRefresh, setMilestoneRefresh] = useState(0);

  useEffect(() => {
    async function fetchProject() {
      try {
        setLoading(true);
        setError("");

        const response = await fetch(
          `/api/projects/${projectId}`
        );

        const data = await response.json();

        if (!response.ok) {
          throw new Error(
            data.message || "Unable to fetch project."
          );
        }

        setProject(data.project);
      } catch (error) {
        console.error("FETCH_PROJECT_ERROR", error);
        setError(error.message);
      } finally {
        setLoading(false);
      }
    }

    fetchProject();
  }, [projectId]);



  useEffect(() => {
    let ignore = false;

    async function fetchMilestones() {
      try {
        setMilestonesLoading(true);
        setMilestonesError("");

        const response = await fetch(
          `/api/projects/${projectId}/milestones`
        );

        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
          throw new Error(
            data.message || `Unable to fetch milestones (${response.status}).`
          );
        }

        if (!ignore) setMilestones(data.milestones);
      } catch (error) {
        console.error("FETCH_MILESTONES_ERROR", error);
        if (!ignore) setMilestonesError(error.message);
      } finally {
        if (!ignore) setMilestonesLoading(false);
      }
    }

    fetchMilestones();

    return () => {
      ignore = true;
    };
  }, [projectId, milestoneRefresh]);



  async function handleCancelProject() {
    const confirmed = window.confirm(
      "Are you sure you want to cancel this project? This action cannot be undone."
    );

    if (!confirmed || cancelling) {
      return;
    }

    try {
      setCancelling(true);
      setCancelError("");

      const response = await fetch(
        `/api/projects/${projectId}/cancel`,
        {
          method: "PATCH",
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.message || "Unable to cancel project."
        );
      }

      setProject(current => ({...current, ...data.project, offerActivity: {...current.offerActivity, pending: 0}}));
    } catch (error) {
      console.error("CANCEL_PROJECT_ERROR", error);
      setCancelError(error.message);
    } finally {
      setCancelling(false);
    }
  }



  async function handleDeleteMilestone(milestoneId) {
    const confirmed = window.confirm(
      "Delete this milestone? This action cannot be undone."
    );

    if (!confirmed) {
      return;
    }

    try {
      const response = await fetch(
        `/api/projects/${projectId}/milestones/${milestoneId}`,
        {
          method: "DELETE",
        }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(
          data.message ||
            `Unable to delete milestone (${response.status}).`
        );
      }

      setMilestones((current) =>
        current.filter((m) => m.id !== milestoneId)
      );
    } catch (error) {
      alert(error.message);
    }
  }


  if (loading) {
    return (
      <div className="mx-auto max-w-[1480px] space-y-5">
        <div className="h-56 animate-pulse rounded-[2rem] bg-[#eadfd2]" />
        <div className="grid gap-5 md:grid-cols-3">
          {[0, 1, 2].map((item) => (
            <div
              key={item}
              className="h-32 animate-pulse rounded-[1.5rem] border border-[#eadfd2] bg-white/60"
            />
          ))}
        </div>
      </div>
    );
  }


  if (error) {
    return (
      <div className="mx-auto max-w-[1480px]">
        <div className="rounded-[2rem] border border-[#fecaca] bg-[#fef2f2] p-6 text-sm font-semibold text-[#b91c1c]">
          {error}
        </div>
      </div>
    );
  }

  if (!project) {
    return null;
  }


  return (
    <>
      <div className="mx-auto max-w-[1480px]">
        <ProjectOverview project={project} milestones={milestonesLoading ? project.milestones || [] : milestones} onPublish={setProject} cancelling={cancelling} cancelError={cancelError} onCancel={handleCancelProject}/>

          {/* MILESTONE PLAN — the shared deal-room planning surface */}

          {project.freelancerId && (
            <div className="mt-5">
              <MilestonePlanPanel
                projectId={projectId}
                viewerId={project.clientId}
                projectStatus={project.status}
                projectBudget={project.budget}
                projectDeadline={project.deadline}
                onPlanChanged={() =>
                  setMilestoneRefresh((key) => key + 1)
                }
                onPlanStateChange={setPlanState}
              />
            </div>
          )}

          {/* MILESTONES */}


          {(project.status === "ACTIVE" || milestones.length > 0 || milestonesError) && <section id="milestones" className="mt-5 scroll-mt-24 rounded-[2rem] border border-[#e4d7c9] bg-[#fffdf9] p-5 shadow-sm sm:p-6">

            {/* Header */}

            <div className="flex flex-wrap items-center justify-between gap-4">

              <div>
                <h2 className="text-xl font-black tracking-[-0.03em] text-[#24130c]">
                  Milestones
                </h2>

                <p className="mt-1 text-sm text-[#806049]">
                  Plan deliverables against the project budget and track their status.
                </p>
              </div>

              <div className="flex items-center gap-3">

                <span className="rounded-full bg-[#f7efe4] px-3 py-1.5 text-xs font-bold text-[#6f2e1c]">
                  {milestones.length}{" "}
                  {milestones.length === 1
                    ? "Milestone"
                    : "Milestones"}
                </span>

                {project.status === "ACTIVE" &&
                  !planState.hasAcknowledged && (
                  <button
                    type="button"
                    onClick={() =>
                      setShowCreateMilestone(true)
                    }
                    className="h-11 rounded-2xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416]"
                  >
                    + Create Milestone
                  </button>
                )}

                {planState.hasAcknowledged && (
                  <span className="rounded-full border border-[#a7f3d0] bg-[#ecfdf5] px-3 py-1.5 text-xs font-bold text-[#047857]">
                    From acknowledged plan
                  </span>
                )}

              </div>
            </div>

            {/* Loading */}

            {milestonesLoading && (
              <p className="mt-6 text-sm font-semibold text-[#7c6858]">
                Loading milestones...
              </p>
            )}

            {/* Error */}

            {milestonesError && (
              <div className="mt-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">
                {milestonesError}
              </div>
            )}

            {/* Empty state */}

            {!milestonesLoading &&
              !milestonesError &&
              milestones.length === 0 && (
                <div className="mt-6 rounded-2xl border border-dashed border-[#eadfd2] bg-[#fffaf3] p-8 text-center">

                  <h3 className="font-black text-[#24130c]">
                    No milestones yet
                  </h3>

                  <p className="mt-2 text-sm font-semibold text-[#7c6858]">
                    Create milestones to divide the project into
                    deliverables, deadlines and payments.
                  </p>

                </div>
              )}

            {/* Milestone cards */}

            {!milestonesLoading &&
              !milestonesError &&
              milestones.length > 0 && (
                <div className="mt-6 space-y-4">

                  {milestones.map((milestone) => {
                    const formattedAmount = Number(
                      milestone.amount
                    ).toLocaleString("en-IN");

                    const formattedDueDate = projectDate(milestone.dueDate);

                    const formattedMilestoneStatus = milestoneStatusLabel(
                      milestone.status
                    );

                    return (
                      <article
                        key={milestone.id}
                        className="rounded-[1.5rem] border border-[#eadfd2] bg-[#fffaf3] p-5"
                      >

                        <div className="flex items-start justify-between gap-5">

                          <div>
                            <h3 className="text-lg font-black tracking-[-0.03em] text-[#24130c]">
                              {milestone.title}
                            </h3>

                            <p className="mt-2 text-sm leading-6 text-[#6f5a4c]">
                              {milestone.description}
                            </p>

                            {milestone.planItemId && (
                              <p className="mt-2 text-xs font-bold text-[#6f2e1c]">
                                From acknowledged plan
                              </p>
                            )}
                          </div>

                          <span className="rounded-full border border-[#eadfd2] bg-white px-3 py-2 text-sm font-bold text-[#6f2e1c]">
                            {formattedMilestoneStatus}
                          </span>

                        </div>

                        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">

                          <div className="rounded-2xl bg-white p-4">

                            <p className="text-xs font-bold text-[#806049]">
                              Milestone Amount
                            </p>

                            <p className="mt-1 text-sm font-black text-[#24130c]">
                              ₹{formattedAmount}
                            </p>

                          </div>

                          <div className="rounded-2xl bg-white p-4">

                            <p className="text-xs font-bold text-[#806049]">
                              Due Date
                            </p>

                            <p className="mt-1 text-sm font-black text-[#24130c]">
                              {formattedDueDate}
                            </p>


                          </div>

                        </div>
                        <MilestoneFundingPanel
                          projectId={projectId}
                          milestone={milestone}
                          eligible={
                            project.status === "ACTIVE" &&
                            Boolean(project.freelancerId) &&
                            (!milestone.planItemId || planState.hasAcknowledged)
                          }
                          onFunded={() => setMilestoneRefresh((key) => key + 1)}
                        />

                        <div className="mt-5 flex flex-wrap justify-end gap-3">

                          {milestone.status === "PENDING" &&
                            !milestone.planItemId &&
                            !planState.hasAcknowledged && (
                            <button
                              type="button"
                              onClick={() => setEditingMilestone(milestone)}
                              className="rounded-2xl border border-[#eadfd2] bg-white px-4 h-11 text-sm font-bold text-[#6f2e1c] transition hover:bg-[#fff7ed]"
                            >
                              Edit
                            </button>
                          )}

                          {milestone.status === "PENDING" &&
                            !milestone.planItemId && (
                            <button
                              type="button"
                              onClick={() => handleDeleteMilestone(milestone.id)}
                              className="rounded-2xl border border-red-200 bg-white px-4 h-11 text-sm font-bold text-red-600 transition hover:bg-red-50"
                            >
                              Delete
                            </button>
                          )}

                        </div>

                      </article>
                    );
                  })}

                </div>
              )}

          </section>}
      </div>

      {/* CREATE MILESTONE MODAL */}

      {showCreateMilestone && (
        <CreateMilestoneModal
          projectId={projectId}
          projectBudget={project.budget}
          existingMilestones={milestones}
          onClose={() =>
            setShowCreateMilestone(false)
          }
          onMilestoneCreated={(newMilestone) => {
            setMilestones((currentMilestones) => [
              ...currentMilestones,
              newMilestone,
            ]);
          }}
        />
      )}
      {editingMilestone && (
        <EditMilestonesModel
          projectId={projectId}
          projectBudget={project.budget}
          existingMilestones={milestones}
          milestone={editingMilestone}
          onClose={() => setEditingMilestone(null)}
          onMilestoneUpdated={(updatedMilestone) => {

            setMilestones((currentMilestones) =>
              currentMilestones.map((milestone) =>
                milestone.id === updatedMilestone.id
                  ? updatedMilestone
                  : milestone
              )
            );

            setEditingMilestone(null);
          }}
        />
      )}

    </>
  );
}
