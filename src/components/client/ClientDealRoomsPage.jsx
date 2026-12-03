"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { projectDate } from "@/lib/project-presentation";
import {
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  Clock3,
  Handshake,
  IndianRupee,
  ListChecks,
  ShieldCheck,
  ClipboardList,
} from "lucide-react";

const statusStyles = {
  ACTIVE: "bg-[#ecfdf5] text-[#047857] border-[#a7f3d0]",
  PAUSED: "bg-[#fffbeb] text-[#b45309] border-[#fde68a]",
  COMPLETED: "bg-[#ecfdf5] text-[#047857] border-[#a7f3d0]",
  CANCELLED: "bg-[#f8fafc] text-[#64748b] border-[#e2e8f0]",
};

const planLabels = {
  DRAFT: "Draft",
  AWAITING_ACKNOWLEDGEMENT: "Awaiting acknowledgement",
  CHANGES_REQUESTED: "Changes requested",
  ACKNOWLEDGED: "Acknowledged",
  SUPERSEDED: "Superseded by a newer version",
  WITHDRAWN: "Withdrawn",
};

function StatusBadge({ status }) {
  return (
    <span
      className={`rounded-full border px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] ${
        statusStyles[status] || statusStyles.ACTIVE
      }`}
    >
      {status}
    </span>
  );
}

function RoomBadges({ room }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <StatusBadge status={room.status} />

      {room.health === "NEEDS_YOUR_REVIEW" && (
        <span className="rounded-full border border-[#fde68a] bg-[#fffbeb] px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] text-[#b45309]">
          Needs your review
        </span>
      )}

      {room.health === "PLAN_TO_ACKNOWLEDGE" && (
        <span className="rounded-full border border-[#ddd6fe] bg-[#f5f3ff] px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] text-[#6d28d9]">
          Plan to acknowledge
        </span>
      )}

      {room.health === "PLAN_TO_REVISE" && (
        <span className="rounded-full border border-[#fde68a] bg-[#fffbeb] px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] text-[#b45309]">
          Plan to revise
        </span>
      )}

      {room.health === "WAITING_FREELANCER" && (
        <span className="rounded-full border border-[#eadfd2] bg-white px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] text-[#7c6858]">
          Waiting on freelancer
        </span>
      )}

      {room.health === "WORK_IN_PROGRESS" && (
        <span className="rounded-full border border-[#f0d7c3] bg-white px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] text-[#7c341d]">
          Work in progress
        </span>
      )}
    </div>
  );
}

function PlanLine({ plan, pendingPlan }) {
  if (!plan && !pendingPlan) {
    return (
      <p className="text-sm font-semibold text-[#7c6858]">
        No milestone plan has been started for this room yet.
      </p>
    );
  }

  // The acknowledged version is the agreement of record; a newer draft stays visibly pending.
  if (plan?.status === "ACKNOWLEDGED") {
    const pending = pendingPlan && pendingPlan.id !== plan.id ? pendingPlan : null;

    return (
      <div className="space-y-1">
        <p className="text-sm font-semibold text-[#7c6858]">
          Agreed milestone plan v{plan.version}:{" "}
          <span className="font-black text-[#24130c]">
            {plan.acknowledgedAt
              ? "Acknowledged " + projectDate(plan.acknowledgedAt)
              : "Acknowledged"}
          </span>
        </p>

        {pending && (
          <p className="text-xs font-bold text-[#b45309]">
            Plan v{pending.version} is{" "}
            {(planLabels[pending.status] || pending.status).toLowerCase()} and does
            not replace the agreed terms until it is acknowledged.
          </p>
        )}
      </div>
    );
  }

  const active = plan || pendingPlan;
  const label = planLabels[active.status] || active.status;

  return (
    <p className="text-sm font-semibold text-[#7c6858]">
      Milestone plan v{active.version}:{" "}
      <span className="font-black text-[#24130c]">{label}</span>
      {active.status === "AWAITING_ACKNOWLEDGEMENT" &&
        (active.authoredByClient
          ? " · waiting on the freelancer"
          : " · waiting on you")}
    </p>
  );
}

function EmptyState() {
  return (
    <div className="rounded-[1.7rem] border border-dashed border-[#d7c3b2] bg-[#fffaf3] p-10 text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-white text-[#6f2e1c]">
        <Handshake size={24} />
      </div>

      <h3 className="mt-4 text-lg font-black text-[#24130c]">
        No deal rooms yet
      </h3>

      <p className="mt-2 text-sm text-[#7c6858]">
        When you accept a freelancer&apos;s proposal, the assigned project opens
        here as a deal room.
      </p>

      <div className="mt-5 flex flex-wrap justify-center gap-3">
        <Link
          href="/client/projects"
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-[#d8c6b6] px-4 text-sm font-bold text-[#6f2e1c] transition hover:bg-[#f8ede1]"
        >
          View your projects
        </Link>

        <Link
          href="/client/freelancers"
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416]"
        >
          Find freelancers
          <ArrowUpRight size={16} />
        </Link>
      </div>
    </div>
  );
}

function RoomCard({ room }) {
  const progress =
    room.milestoneSummary.total === 0
      ? 0
      : Math.round(
          (room.milestoneSummary.approved / room.milestoneSummary.total) * 100
        );

  return (
    <article className="rounded-[1.7rem] border border-[#eadfd2] bg-[#fffaf3] p-5 transition hover:border-[#d7c3b2] hover:bg-white">
      <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-start">
        <div className="min-w-0">
          <RoomBadges room={room} />

          <h3 className="mt-4 text-xl font-black tracking-[-0.04em] text-[#24130c]">
            {room.title}
          </h3>

          <p className="mt-2 text-sm font-semibold text-[#9b7a64]">
            Freelancer: {room.freelancer?.name || "Not assigned"}
          </p>
        </div>

        <Link
          href={`/client/projects/${room.id}`}
          className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-[#6f2e1c] px-5 text-sm font-black text-white transition hover:bg-[#5b2416]"
        >
          Open Room
          <ArrowUpRight size={17} />
        </Link>
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-3">
        <div className="rounded-2xl bg-white p-4">
          <div className="mb-2 flex items-center gap-2 text-[#9b7a64]">
            <IndianRupee size={15} />
            <p className="text-[11px] font-black uppercase tracking-[0.16em]">
              Budget
            </p>
          </div>

          <p className="text-sm font-black text-[#24130c]">{room.budgetDisplay}</p>
        </div>

        <div className="rounded-2xl bg-white p-4">
          <div className="mb-2 flex items-center gap-2 text-[#9b7a64]">
            <ShieldCheck size={15} />
            <p className="text-[11px] font-black uppercase tracking-[0.16em]">
              Agreed Value
            </p>
          </div>

          {room.agreedValueDisplay ? (
            <>
              <p className="text-sm font-black text-[#24130c]">
                {room.agreedValueDisplay}
              </p>

              <p className="mt-1 text-xs font-semibold text-[#9b7a64]">
                Approved {room.milestoneSummary.approvedAmountDisplay}
              </p>
            </>
          ) : (
            <p className="text-xs font-semibold text-[#9b7a64]">
              Legacy assignment — no agreed value recorded.
            </p>
          )}
        </div>

        <div className="rounded-2xl bg-white p-4">
          <div className="mb-2 flex items-center gap-2 text-[#9b7a64]">
            <CalendarClock size={15} />
            <p className="text-[11px] font-black uppercase tracking-[0.16em]">
              Deadline
            </p>
          </div>

          <p className="text-sm font-black text-[#24130c]">
            {room.deadlineDisplay}
          </p>
        </div>
      </div>

      <div className="mt-5">
        <div className="mb-2 flex items-center justify-between text-xs font-bold text-[#9b7a64]">
          <span>
            Milestones {room.milestoneSummary.approved}/
            {room.milestoneSummary.total} approved
          </span>

          <span>{progress}%</span>
        </div>

        <div className="h-2.5 overflow-hidden rounded-full bg-[#eadfd2]">
          <div
            className="h-full rounded-full bg-gradient-to-r from-[#6f2e1c] to-[#f4b454]"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>

      <div className="mt-4 space-y-2 rounded-2xl bg-white px-4 py-3">
        <div className="flex items-start gap-2">
          <ClipboardList size={16} className="mt-0.5 shrink-0 text-[#6f2e1c]" />
          <PlanLine plan={room.plan} pendingPlan={room.pendingPlan} />
        </div>

        <div className="flex items-start gap-2 border-t border-[#f1e6d8] pt-2">
          <Clock3 size={16} className="mt-0.5 shrink-0 text-[#b45309]" />

          <p className="text-sm font-semibold text-[#7c6858]">
            Next action:{" "}
            <span className="font-black text-[#24130c]">{room.nextAction}</span>
          </p>
        </div>
      </div>
    </article>
  );
}

export default function ClientDealRoomsPage() {
  const [dealRoomData, setDealRoomData] = useState({
    stats: {
      totalDealRooms: 0,
      activeDealRooms: 0,
      pausedDealRooms: 0,
      completedDealRooms: 0,
      submittedMilestones: 0,
      plansToAcknowledge: 0,
      agreedValueDisplay: "₹0",
    },
    dealRooms: [],
  });
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let ignore = false;

    async function loadDealRooms() {
      try {
        setLoading(true);
        setErrorMessage("");

        const response = await fetch("/api/client/deal-rooms", {
          method: "GET",
          cache: "no-store",
        });

        const result = await response.json().catch(() => ({}));

        if (!response.ok || !result.success) {
          throw new Error(result.message || "Unable to load deal rooms.");
        }

        if (!ignore) {
          setDealRoomData(result.data);
        }
      } catch (error) {
        if (!ignore) {
          setErrorMessage(error.message || "Unable to load deal rooms.");
        }
      } finally {
        if (!ignore) {
          setLoading(false);
        }
      }
    }

    loadDealRooms();

    return () => {
      ignore = true;
    };
  }, [reloadKey]);

  const dealRooms = useMemo(
    () => dealRoomData.dealRooms || [],
    [dealRoomData.dealRooms]
  );

  const stats = dealRoomData.stats || {};

  if (loading) {
    return (
      <div className="mx-auto max-w-[1480px] space-y-6">
        <div className="rounded-[2rem] border border-[#eadfd2] bg-[#fffaf3] p-8 shadow-sm">
          <p className="text-sm font-bold text-[#7c6858]">
            Loading your deal rooms...
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-4">
          {[0, 1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-28 animate-pulse rounded-[1.5rem] border border-[#eadfd2] bg-white/60"
            />
          ))}
        </div>
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="mx-auto max-w-[1480px] space-y-6">
        <div className="rounded-[2rem] border border-[#fecaca] bg-[#fff7f7] p-8 shadow-sm">
          <h2 className="text-xl font-black text-[#24130c]">
            Unable to load deal rooms
          </h2>

          <p className="mt-2 text-sm font-semibold text-[#b91c1c]">
            {errorMessage}
          </p>

          <button
            type="button"
            onClick={() => setReloadKey((key) => key + 1)}
            className="mt-5 inline-flex h-11 items-center justify-center rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416]"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1480px] space-y-6">
      <section className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
        <div>
          <p className="text-sm font-bold uppercase tracking-[0.18em] text-[#9b7a64]">
            Deal Rooms
          </p>

          <h1 className="mt-2 text-3xl font-black tracking-[-0.05em] text-[#24130c] sm:text-4xl">
            Manage your secure freelancer workspaces.
          </h1>

          <p className="mt-3 max-w-2xl text-sm leading-6 text-[#7c6858]">
            Each deal room keeps agreed terms, milestone plans, submissions,
            messages, and timeline evidence in one place.
          </p>
        </div>

        <Link
          href="/client/projects"
          className="inline-flex h-12 items-center justify-center gap-2 rounded-2xl bg-[#6f2e1c] px-5 text-sm font-black text-white shadow-lg shadow-[#6f2e1c]/20 transition hover:bg-[#5b2416]"
        >
          <Handshake size={18} />
          View All Projects
        </Link>
      </section>

      <section className="grid gap-4 md:grid-cols-4">
        {[
          {
            label: "Active Rooms",
            value: stats.activeDealRooms || 0,
            icon: Handshake,
          },
          {
            label: "Agreed Value",
            value: stats.agreedValueDisplay || "₹0",
            icon: IndianRupee,
          },
          {
            label: "Awaiting Your Review",
            value: stats.submittedMilestones || 0,
            icon: ListChecks,
          },
          {
            label: "Plans To Acknowledge",
            value: stats.plansToAcknowledge || 0,
            icon: ClipboardList,
          },
        ].map((stat) => {
          const Icon = stat.icon;

          return (
            <div
              key={stat.label}
              className="rounded-[1.5rem] border border-[#eadfd2] bg-white/80 p-5 shadow-sm"
            >
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-bold text-[#7c6858]">
                    {stat.label}
                  </p>

                  <h3 className="mt-2 text-3xl font-black tracking-[-0.05em] text-[#24130c]">
                    {stat.value}
                  </h3>
                </div>

                <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[#f0d7c3] bg-[#fff7ed] text-[#7c341d]">
                  <Icon size={19} />
                </div>
              </div>
            </div>
          );
        })}
      </section>

      <section className="grid gap-6 xl:grid-cols-[1.35fr_0.65fr]">
        <div className="rounded-[2rem] border border-[#eadfd2] bg-white/80 p-6 shadow-sm">
          <div className="mb-5">
            <h2 className="text-xl font-black tracking-[-0.03em] text-[#24130c]">
              Your Deal Rooms
            </h2>

            <p className="mt-1 text-sm font-medium text-[#9b7a64]">
              Open a room to review plans, milestones, submissions, and timeline.
            </p>
          </div>

          <div className="space-y-4">
            {dealRooms.map((room) => (
              <RoomCard key={room.id} room={room} />
            ))}

            {dealRooms.length === 0 && <EmptyState />}
          </div>
        </div>

        <aside className="space-y-6">
          <div className="rounded-[2rem] border border-[#eadfd2] bg-gradient-to-br from-[#35170f] to-[#7c341d] p-6 text-white shadow-xl shadow-[#7c341d]/20">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/10 text-[#f4b454]">
              <ShieldCheck size={24} />
            </div>

            <h2 className="mt-5 text-2xl font-black tracking-[-0.04em]">
              Proof-first collaboration.
            </h2>

            <p className="mt-3 text-sm leading-6 text-white/65">
              Keep every plan, milestone, revision, and submission inside the
              room so both sides have a clean proof trail.
            </p>

            <div className="mt-5 space-y-3">
              {[
                "Confirm the accepted terms",
                "Acknowledge the milestone plan",
                "Review submitted work on time",
                "Use the timeline as dispute evidence",
              ].map((item) => (
                <div key={item} className="flex items-center gap-3">
                  <CheckCircle2 size={17} className="text-[#f4b454]" />

                  <p className="text-sm font-semibold text-white/78">{item}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-[2rem] border border-[#eadfd2] bg-white/80 p-6 shadow-sm">
            <h2 className="text-xl font-black tracking-[-0.03em] text-[#24130c]">
              Room Lifecycle
            </h2>

            <div className="mt-5 space-y-4">
              {[
                {
                  step: "01",
                  title: "Proposal accepted",
                  text: "You award the project and a deal room opens.",
                },
                {
                  step: "02",
                  title: "Plan agreed",
                  text: "You acknowledge the milestone plan before work starts.",
                },
                {
                  step: "03",
                  title: "Work submitted",
                  text: "The freelancer submits milestone work for review.",
                },
                {
                  step: "04",
                  title: "Work approved",
                  text: "You approve the milestone and it counts as complete.",
                },
              ].map((item) => (
                <div key={item.step} className="flex gap-4">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#fff7ed] text-sm font-black text-[#6f2e1c]">
                    {item.step}
                  </div>

                  <div>
                    <h3 className="text-sm font-black text-[#24130c]">
                      {item.title}
                    </h3>

                    <p className="mt-1 text-sm leading-5 text-[#7c6858]">
                      {item.text}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </aside>
      </section>
    </div>
  );
}
