"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, FileText, Plus, Send, Trash2, X } from "lucide-react";
import { projectDate } from "@/lib/project-presentation";
import { milestoneStatusLabel, milestoneStatusTone } from "@/lib/milestone-status";

const OPEN_STATUSES = ["DRAFT", "AWAITING_ACKNOWLEDGEMENT", "CHANGES_REQUESTED"];

const planBadgeStyles = {
  DRAFT: "bg-[#f8fafc] text-[#475569] border-[#e2e8f0]",
  AWAITING_ACKNOWLEDGEMENT: "bg-[#fffbeb] text-[#b45309] border-[#fde68a]",
  CHANGES_REQUESTED: "bg-[#fff7ed] text-[#c2410c] border-[#fed7aa]",
  ACKNOWLEDGED: "bg-[#ecfdf5] text-[#047857] border-[#a7f3d0]",
  SUPERSEDED: "bg-[#f8fafc] text-[#64748b] border-[#e2e8f0]",
  WITHDRAWN: "bg-[#f8fafc] text-[#64748b] border-[#e2e8f0]",
};

function statusLabel(status) {
  return String(status || "").split("_").join(" ");
}

function money(value) {
  return (
    "₹" +
    Number(value || 0).toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

function dateInput(value) {
  return value ? String(value).slice(0, 10) : "";
}

function Badge({ status, palette, label, tone }) {
  return (
    <span
      className={`rounded-full border px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.08em] ${
        tone || palette[status] || palette.PENDING || "border-[#e2e8f0] bg-[#f8fafc] text-[#64748b]"
      }`}
    >
      {label || statusLabel(status)}
    </span>
  );
}

function blankItem() {
  return { title: "", description: "", amount: "", dueDate: "" };
}

/**
 * Shared Deal Room plan surface. Both portals render the same projection from the
 * milestone-plan API; the backend still derives the actor and enforces each turn.
 */
export default function MilestonePlanPanel({
  projectId,
  viewerId,
  projectStatus,
  projectBudget,
  projectDeadline,
  onPlanChanged,
  onPlanStateChange,
}) {
  const [plans, setPlans] = useState([]);
  const [agreement, setAgreement] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState("");
  const [expandedId, setExpandedId] = useState(null);
  const [composing, setComposing] = useState(false);
  const [form, setForm] = useState({ items: [blankItem()], note: "" });
  const [reasonFor, setReasonFor] = useState(null);
  const [reason, setReason] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let ignore = false;

    async function fetchPlans() {
      try {
        setLoading(true);
        setLoadError("");

        const response = await fetch(
          `/api/projects/${projectId}/milestone-plans`,
          { cache: "no-store" }
        );
        const payload = await response.json().catch(() => ({}));

        if (!response.ok) {
          throw new Error(
            payload.message ||
              `Unable to load the milestone plan (${response.status}).`
          );
        }

        if (ignore) return;

        const list = payload.data?.plans || [];
        setAgreement(payload.data?.agreement || null);
        setPlans(list);
        onPlanStateChange?.({
          hasAcknowledged: list.some(
            (plan) => plan.status === "ACKNOWLEDGED"
          ),
        });
        setExpandedId(
          (current) =>
            current ||
            [...list].reverse().find((plan) => plan.status === "ACKNOWLEDGED")
              ?.id ||
            list.at(-1)?.id ||
            null
        );
      } catch (error) {
        if (ignore) return;
        setLoadError(error.message);
        // The server still refuses manual milestones on an acknowledged plan; this only
        // avoids hiding the legacy form when the plan cannot be read.
        onPlanStateChange?.({ hasAcknowledged: false });
      } finally {
        if (!ignore) setLoading(false);
      }
    }

    fetchPlans();

    return () => {
      ignore = true;
    };
  }, [projectId, onPlanStateChange, reloadKey]);

  const latest = plans.at(-1) || null;
  const openPlan = plans.find((plan) => OPEN_STATUSES.includes(plan.status));
  const acknowledged =
    plans.find((plan) => plan.id === agreement?.planVersionId) ||
    plans.find((plan) => plan.status === "ACKNOWLEDGED");
  const current = acknowledged || openPlan || latest;
  const canCompose =
    projectStatus === "ACTIVE" &&
    (!openPlan || openPlan.status === "CHANGES_REQUESTED");
  const total = form.items.reduce(
    (sum, item) => sum + (Number(item.amount) || 0),
    0
  );
  const maxDate = dateInput(projectDeadline);

  async function act(plan, action, extra = {}) {
    setBusy(action + ":" + plan.id);
    setActionError("");

    try {
      const response = await fetch(
        `/api/projects/${projectId}/milestone-plans/${plan.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...extra }),
        }
      );
      const payload = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(
          payload.message ||
            `Unable to update the plan (${response.status}).`
        );
      }

      setReasonFor(null);
      setReason("");
      setReloadKey((key) => key + 1);
      onPlanChanged?.(payload.data);
    } catch (error) {
      setActionError(error.message);
    } finally {
      setBusy("");
    }
  }

  async function acknowledge(plan) {
    const confirmed = window.confirm(
      "Acknowledge this plan? Its items become the project milestones."
    );
    if (!confirmed) return;
    await act(plan, "ACKNOWLEDGE");
  }

  function startComposing(template) {
    setActionError("");
    setComposing(true);
    setForm({
      note: "",
      items: template
        ? template.items.map((item) => ({
            title: item.title,
            description: item.description || "",
            amount: item.amount,
            dueDate: dateInput(item.dueDate),
          }))
        : [blankItem()],
    });
  }

  function updateItem(index, field, value) {
    setForm((current) => ({
      ...current,
      items: current.items.map((item, position) =>
        position === index ? { ...item, [field]: value } : item
      ),
    }));
  }

  function removeItem(index) {
    setForm((current) => ({
      ...current,
      items:
        current.items.length === 1
          ? [blankItem()]
          : current.items.filter((_, position) => position !== index),
    }));
  }

  async function handleCreate(event) {
    event.preventDefault();
    setBusy("create");
    setActionError("");

    try {
      const items = form.items.map((item) => {
        const title = item.title.trim();
        if (!title || !String(item.amount).trim() || !item.dueDate) {
          throw new Error("Every plan item needs a title, amount and due date.");
        }
        const row = {
          title,
          amount: String(item.amount).trim(),
          dueDate: item.dueDate,
        };
        if (item.description.trim()) row.description = item.description.trim();
        return row;
      });

      const response = await fetch(
        `/api/projects/${projectId}/milestone-plans`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            form.note.trim() ? { items, note: form.note.trim() } : { items }
          ),
        }
      );
      const payload = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(
          payload.message ||
            `Unable to create the plan (${response.status}).`
        );
      }

      setComposing(false);
      setForm({ items: [blankItem()], note: "" });
      if (payload.data?.plan?.id) setExpandedId(payload.data.plan.id);
      setReloadKey((key) => key + 1);
      onPlanChanged?.(payload.data);
    } catch (error) {
      setActionError(error.message);
    } finally {
      setBusy("");
    }
  }

  const ordered = [...plans].reverse();

  return (
    <section className="rounded-[2rem] border border-[#e4d7c9] bg-[#fffdf9] p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <FileText size={18} className="text-[#7c341d]" />
            <h2 className="text-xl font-black tracking-[-0.03em] text-[#24130c]">
              Milestone plan
            </h2>
            {current && <Badge status={current.status} palette={planBadgeStyles} />}
          </div>
          <p className="mt-1 text-sm text-[#806049]">
            Agree the delivery stages together. Acknowledged items become the
            project milestones.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {current && (
            <span className="rounded-full bg-[#f7efe4] px-3 py-1.5 text-xs font-bold text-[#6f2e1c]">
              Version {current.version}
            </span>
          )}
          {canCompose && !composing && (
            <button
              type="button"
              onClick={() =>
                startComposing(
                  openPlan?.status === "CHANGES_REQUESTED" ? openPlan : null
                )
              }
              className="inline-flex h-11 items-center gap-2 rounded-2xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416]"
            >
              <Plus size={16} />
              {openPlan ? "Revise plan" : "Propose plan"}
            </button>
          )}
        </div>
      </div>

      {agreement && (
        <div className="mt-5 rounded-2xl border border-[#a7f3d0] bg-[#ecfdf5] px-4 py-3">
          <p className="text-sm font-black text-[#047857]">
            Agreed terms · plan v{agreement.version}
          </p>

          <p className="mt-1 text-xs font-semibold text-[#065f46]">
            {agreement.itemCount}{" "}
            {agreement.itemCount === 1 ? "milestone" : "milestones"} ·{" "}
            {money(agreement.totalAmount)} · acknowledged{" "}
            {projectDate(agreement.acknowledgedAt)} by{" "}
            {agreement.acknowledgedBy?.name || "participant"}
            {agreement.acceptedOfferId
              ? " · from the accepted agreement"
              : " · legacy assignment without a versioned offer"}
          </p>

          {openPlan && (
            <p className="mt-2 text-xs font-bold text-[#b45309]">
              Version {openPlan.version} is {statusLabel(openPlan.status).toLowerCase()}{" "}
              and does not replace these agreed terms until it is acknowledged.
            </p>
          )}
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {loadError}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {actionError}
        </div>
      )}

      {composing && (
        <form
          onSubmit={handleCreate}
          className="mt-5 rounded-[1.5rem] border border-[#eadfd2] bg-[#fffaf3] p-4"
        >
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-black text-[#24130c]">
              New plan version
            </h3>
            <button
              type="button"
              onClick={() => {
                setComposing(false);
                setActionError("");
              }}
              className="rounded-xl p-2 text-[#6f2e1c] hover:bg-[#f7efe4]"
              aria-label="Close plan form"
            >
              <X size={18} />
            </button>
          </div>

          <div className="mt-4 space-y-3">
            {form.items.map((item, index) => (
              <div
                key={index}
                className="rounded-2xl border border-[#eadfd2] bg-white p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-black uppercase tracking-[0.12em] text-[#9b7a64]">
                    Item {index + 1}
                  </p>
                  <button
                    type="button"
                    onClick={() => removeItem(index)}
                    className="rounded-lg p-1.5 text-red-600 hover:bg-red-50"
                    aria-label={`Remove plan item ${index + 1}`}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>

                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <label className="text-xs font-bold text-[#6f5a4c] sm:col-span-2">
                    Title
                    <input
                      type="text"
                      value={item.title}
                      onChange={(event) =>
                        updateItem(index, "title", event.target.value)
                      }
                      maxLength={180}
                      placeholder="Example: Discovery and wireframes"
                      className="mt-1 h-10 w-full rounded-xl border border-[#eadfd2] px-3 text-sm font-semibold outline-none focus:border-[#8B5A2B]"
                    />
                  </label>

                  <label className="text-xs font-bold text-[#6f5a4c]">
                    Amount (INR)
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0.01"
                      step="0.01"
                      value={item.amount}
                      onChange={(event) =>
                        updateItem(index, "amount", event.target.value)
                      }
                      placeholder="5000"
                      className="mt-1 h-10 w-full rounded-xl border border-[#eadfd2] px-3 text-sm font-semibold outline-none focus:border-[#8B5A2B]"
                    />
                  </label>

                  <label className="text-xs font-bold text-[#6f5a4c]">
                    Due date
                    <input
                      type="date"
                      value={item.dueDate}
                      max={maxDate || undefined}
                      onChange={(event) =>
                        updateItem(index, "dueDate", event.target.value)
                      }
                      className="mt-1 h-10 w-full rounded-xl border border-[#eadfd2] px-3 text-sm font-semibold outline-none focus:border-[#8B5A2B]"
                    />
                  </label>

                  <label className="text-xs font-bold text-[#6f5a4c] sm:col-span-2">
                    Description (optional)
                    <textarea
                      value={item.description}
                      onChange={(event) =>
                        updateItem(index, "description", event.target.value)
                      }
                      rows={2}
                      maxLength={4000}
                      placeholder="What this stage delivers."
                      className="mt-1 w-full resize-none rounded-xl border border-[#eadfd2] px-3 py-2 text-sm font-semibold outline-none focus:border-[#8B5A2B]"
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={() =>
                setForm((current) => ({
                  ...current,
                  items: [...current.items, blankItem()],
                }))
              }
              className="inline-flex h-10 items-center gap-2 rounded-xl border border-[#eadfd2] bg-white px-3 text-xs font-black text-[#6f2e1c] hover:bg-[#fff7ed]"
            >
              <Plus size={15} />
              Add item
            </button>
            <p className="text-xs font-bold text-[#806049]">
              Total {money(total)} of {money(projectBudget)}
            </p>
          </div>

          <label className="mt-3 block text-xs font-bold text-[#6f5a4c]">
            Note (optional)
            <input
              type="text"
              value={form.note}
              onChange={(event) =>
                setForm((current) => ({ ...current, note: event.target.value }))
              }
              maxLength={4000}
              placeholder="Context for the other participant."
              className="mt-1 h-10 w-full rounded-xl border border-[#eadfd2] px-3 text-sm font-semibold outline-none focus:border-[#8B5A2B]"
            />
          </label>

          <div className="mt-4 flex justify-end gap-2 border-t border-[#eadfd2] pt-4">
            <button
              type="button"
              onClick={() => setComposing(false)}
              disabled={busy === "create"}
              className="h-10 rounded-xl border border-[#eadfd2] bg-white px-4 text-sm font-black text-[#6f2e1c]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy === "create" || total > Number(projectBudget)}
              className="h-10 rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy === "create" ? "Saving..." : "Save draft plan"}
            </button>
          </div>
        </form>
      )}

      {loading && (
        <p className="mt-5 text-sm font-semibold text-[#7c6858]">
          Loading milestone plan...
        </p>
      )}

      {!loading && !loadError && plans.length === 0 && (
        <div className="mt-5 rounded-2xl border border-dashed border-[#eadfd2] bg-[#fffaf3] p-8 text-center">
          <h3 className="font-black text-[#24130c]">No milestone plan yet</h3>
          <p className="mt-2 text-sm font-semibold text-[#7c6858]">
            Propose the delivery stages. Nothing becomes a milestone until the
            other participant acknowledges the plan.
          </p>
        </div>
      )}

      {!loading && !loadError && plans.length > 0 && (
        <div className="mt-5 space-y-3">
          {ordered.map((plan) => {
            const isAuthor = plan.createdById === viewerId;
            const expanded = plan.id === expandedId;
            const working = busy.endsWith(":" + plan.id);

            return (
              <article
                key={plan.id}
                className="rounded-[1.5rem] border border-[#eadfd2] bg-[#fffaf3]"
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedId((current) =>
                      current === plan.id ? null : plan.id
                    )
                  }
                  className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-black text-[#24130c]">
                      Version {plan.version}
                    </span>
                    <Badge status={plan.status} palette={planBadgeStyles} />
                    <span className="text-xs font-semibold text-[#9b7a64]">
                      {plan.items.length}{" "}
                      {plan.items.length === 1 ? "item" : "items"} ·{" "}
                      {money(
                        plan.items.reduce(
                          (sum, item) => sum + Number(item.amount),
                          0
                        )
                      )}
                    </span>
                  </div>
                  <span className="text-xs font-bold text-[#806049]">
                    {isAuthor ? "You proposed" : "From " + (plan.createdBy?.name || "participant")}
                  </span>
                </button>

                {expanded && (
                  <div className="border-t border-[#eadfd2] px-4 py-4">
                    {plan.submittedAt && (
                      <p className="text-xs font-semibold text-[#7c6858]">
                        Submitted {projectDate(plan.submittedAt)}
                        {plan.acknowledgedAt
                          ? " · Acknowledged " +
                            projectDate(plan.acknowledgedAt) +
                            " by " +
                            (plan.acknowledgedBy?.name || "participant")
                          : ""}
                      </p>
                    )}

                    {plan.status === "CHANGES_REQUESTED" && plan.changeReason && (
                      <div className="mt-3 rounded-xl border border-[#fed7aa] bg-[#fff7ed] px-3 py-2 text-sm text-[#9a3412]">
                        <span className="font-black">Changes requested: </span>
                        {plan.changeReason}
                      </div>
                    )}

                    <ol className="mt-3 space-y-2">
                      {plan.items.map((item) => (
                        <li
                          key={item.id}
                          className="rounded-xl border border-[#eadfd2] bg-white p-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-sm font-black text-[#24130c]">
                                {item.position + 1}. {item.title}
                              </p>
                              {item.description && (
                                <p className="mt-1 text-xs leading-5 text-[#7c6858]">
                                  {item.description}
                                </p>
                              )}
                            </div>
                            <div className="text-right">
                              <p className="text-sm font-black text-[#24130c]">
                                {money(item.amount)}
                              </p>
                              <p className="mt-0.5 text-[11px] font-bold text-[#b45309]">
                                Due {projectDate(item.dueDate)}
                              </p>
                            </div>
                          </div>
                          {item.milestone && (
                            <div className="mt-2 flex items-center gap-2">
                              <span className="text-[11px] font-bold text-[#9b7a64]">
                                Milestone
                              </span>
                              <Badge
                                status={item.milestone.status}
                                label={milestoneStatusLabel(item.milestone.status)}
                                tone={milestoneStatusTone(item.milestone.status)}
                              />
                            </div>
                          )}
                        </li>
                      ))}
                    </ol>

                    {plan.events.length > 0 && (
                      <ul className="mt-4 space-y-1 border-t border-[#eadfd2] pt-3">
                        {plan.events.map((event) => (
                          <li
                            key={event.id}
                            className="text-[11px] font-semibold text-[#806049]"
                          >
                            <span className="font-black text-[#57351f]">
                              {statusLabel(event.action)}
                            </span>{" "}
                            · {event.actor?.name || "participant"} ·{" "}
                            {projectDate(event.createdAt)}
                            {event.note ? " · " + event.note : ""}
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="mt-4 flex flex-wrap gap-2">
                      {plan.status === "DRAFT" && isAuthor && (
                        <button
                          type="button"
                          disabled={working}
                          onClick={() => act(plan, "SUBMIT")}
                          className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416] disabled:opacity-60"
                        >
                          <Send size={15} />
                          {working ? "Submitting..." : "Submit for acknowledgement"}
                        </button>
                      )}

                      {plan.status === "AWAITING_ACKNOWLEDGEMENT" && !isAuthor && (
                        <>
                          <button
                            type="button"
                            disabled={working}
                            onClick={() => acknowledge(plan)}
                            className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416] disabled:opacity-60"
                          >
                            <CheckCircle2 size={15} />
                            Acknowledge plan
                          </button>
                          <button
                            type="button"
                            disabled={working}
                            onClick={() => {
                              setReasonFor(reasonFor === plan.id ? null : plan.id);
                              setReason("");
                            }}
                            className="inline-flex h-10 items-center rounded-xl border border-[#eadfd2] bg-white px-4 text-sm font-bold text-[#6f2e1c] hover:bg-[#fff7ed]"
                          >
                            Request changes
                          </button>
                        </>
                      )}

                      {OPEN_STATUSES.includes(plan.status) && isAuthor && (
                        <button
                          type="button"
                          disabled={working}
                          onClick={() => act(plan, "WITHDRAW")}
                          className="inline-flex h-10 items-center rounded-xl border border-[#fecaca] bg-white px-4 text-sm font-bold text-[#b91c1c] hover:bg-red-50 disabled:opacity-60"
                        >
                          Withdraw
                        </button>
                      )}

                      {plan.status === "CHANGES_REQUESTED" && isAuthor && (
                        <button
                          type="button"
                          onClick={() => startComposing(plan)}
                          className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white hover:bg-[#5b2416]"
                        >
                          <Plus size={15} />
                          Create revision
                        </button>
                      )}
                    </div>

                    {reasonFor === plan.id && (
                      <div className="mt-3 rounded-xl border border-[#eadfd2] bg-white p-3">
                        <label className="text-xs font-bold text-[#6f5a4c]">
                          What should change?
                          <textarea
                            value={reason}
                            onChange={(event) => setReason(event.target.value)}
                            rows={2}
                            maxLength={4000}
                            className="mt-1 w-full resize-none rounded-xl border border-[#eadfd2] px-3 py-2 text-sm font-semibold outline-none focus:border-[#8B5A2B]"
                          />
                        </label>
                        <div className="mt-2 flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setReasonFor(null)}
                            className="h-9 rounded-xl border border-[#eadfd2] px-3 text-xs font-black text-[#6f2e1c]"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={working || !reason.trim()}
                            onClick={() =>
                              act(plan, "REQUEST_CHANGES", {
                                reason: reason.trim(),
                              })
                            }
                            className="h-9 rounded-xl bg-[#6f2e1c] px-3 text-xs font-black text-white disabled:opacity-60"
                          >
                            {working ? "Sending..." : "Send request"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
