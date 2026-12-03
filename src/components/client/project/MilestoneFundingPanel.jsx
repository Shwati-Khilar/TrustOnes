"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import {
  fundingErrorCopy,
  fundingStageCopy,
  fundingView,
} from "@/lib/funding-presentation";
import { formatCurrency } from "@/lib/project-presentation";

// The sandbox checkout. Nothing in this panel decides that a milestone is funded:
// the backend order, sandbox receipt and verification each confirm a step, and only
// the verification response moves the funding state to Funded.
const SANDBOX_NOTE = "Sandbox only — no real money moves.";

function idempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "key-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

async function callApi(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    return { ok: false, network: true, status: 0, body: {} };
  }
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

const primaryButton =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#6f2e1c] px-4 text-sm font-black text-white transition hover:bg-[#5b2416] disabled:cursor-not-allowed disabled:opacity-60";
const secondaryButton =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-[#d8c6b6] bg-white px-4 text-sm font-bold text-[#713923] transition hover:bg-[#f8ede1] disabled:cursor-not-allowed disabled:opacity-60";

export default function MilestoneFundingPanel({
  projectId,
  milestone,
  eligible = true,
  onFunded,
}) {
  const view = fundingView(milestone);
  const [stageOverride, setStageOverride] = useState(null);
  const [checkout, setCheckout] = useState(null);
  const [phase, setPhase] = useState("");
  const [feedback, setFeedback] = useState(null);
  const busy = useRef(false);
  const dialogRef = useRef(null);
  const payRef = useRef(null);
  const titleId = useId();

  const stage = stageOverride || view.stage;
  const state = stage === view.stage ? view : fundingStageCopy(stage);
  const canStart =
    eligible &&
    milestone.status === "PENDING" &&
    (stage === "AWAITING_FUNDING" || stage === "PAYMENT_FAILED");
  const canResume =
    eligible && milestone.status === "PENDING" && stage === "PAYMENT_INITIATED";

  useEffect(() => {
    if (checkout) payRef.current?.focus();
  }, [checkout]);

  function openDialog(event) {
    // A second click must never start another provider order.
    if (busy.current) return;
    if (event) event.preventDefault();
    startFunding();
  }

  async function startFunding() {
    if (busy.current || !(canStart || canResume)) return;

    busy.current = true;
    setPhase("starting");
    setFeedback(null);

    try {
      const result = await callApi(
        "/api/projects/" + projectId + "/milestones/" + milestone.id + "/payment",
        { method: "POST", headers: { "Idempotency-Key": idempotencyKey() } }
      );

      if (!result.ok) {
        setFeedback({ type: "error", ...fundingErrorCopy(result) });
        return;
      }

      const order = result.body?.checkout;
      if (!order?.orderId) {
        setFeedback({
          type: "error",
          title: "No sandbox order",
          message:
            "TrustOnes did not return a sandbox order id. Nothing was charged; try again.",
        });
        return;
      }

      setCheckout({
        orderId: order.orderId,
        amount: order.amount,
        currency: order.currency,
      });
      setStageOverride("PAYMENT_INITIATED");
    } finally {
      busy.current = false;
      setPhase("");
    }
  }

  function closeCheckout() {
    if (busy.current) return;
    setCheckout(null);
    setFeedback({
      type: "info",
      title: "Checkout closed",
      message:
        "No payment was sent. The sandbox order is still open — resume checkout when you are ready.",
    });
  }

  function onDialogKeyDown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeCheckout();
    }
  }

  async function payAndVerify() {
    if (busy.current || !checkout) return;

    busy.current = true;
    setFeedback(null);
    const path = "/api/projects/" + projectId + "/milestones/" + milestone.id;

    try {
      setPhase("paying");
      const receipt = await callApi(path + "/payment/sandbox", { method: "POST" });

      if (!receipt.ok || !receipt.body?.sandbox) {
        setFeedback({ type: "error", ...fundingErrorCopy(receipt) });
        return;
      }

      setPhase("verifying");
      const verified = await callApi(path + "/payment/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(receipt.body.sandbox),
      });

      if (!verified.ok) {
        setFeedback({ type: "error", ...fundingErrorCopy(verified) });
        return;
      }

      // Only the backend-confirmed result unlocks the milestone, never the
      // checkout UI's own success screen.
      setCheckout(null);
      setStageOverride("FUNDED");
      setFeedback({
        type: "success",
        title: "Milestone funded",
        message: verified.body.replayed
          ? "This sandbox payment was already verified. The milestone is funded."
          : "TrustOnes verified the sandbox payment and locked escrow. Work is now unlocked.",
      });
      onFunded?.(verified.body);
    } finally {
      busy.current = false;
      setPhase("");
    }
  }

  const phaseText =
    phase === "starting"
      ? "Starting sandbox funding…"
      : phase === "paying"
        ? "Opening sandbox checkout…"
        : phase === "verifying"
          ? "Verifying payment…"
          : "";

  const alertTone =
    feedback?.type === "success"
      ? "border-[#a7f3d0] bg-[#ecfdf5] text-[#047857]"
      : feedback?.type === "info"
        ? "border-[#fde68a] bg-[#fffbeb] text-[#b45309]"
        : "border-[#fecaca] bg-[#fef2f2] text-[#b91c1c]";

  return (
    <div className="mt-4 rounded-2xl border border-[#eadfd2] bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-bold text-[#806049]">Funding</p>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full border px-3 py-1 text-[11px] font-black uppercase tracking-[0.08em] ${state.tone}`}
            >
              {state.label}
            </span>

            {state.funded && (
              <span className="inline-flex items-center gap-1 rounded-full border border-[#a7f3d0] bg-[#ecfdf5] px-3 py-1 text-[11px] font-black text-[#047857]">
                <ShieldCheck size={13} /> Work unlocked
              </span>
            )}
          </div>

          <p className="mt-2 max-w-2xl text-sm leading-6 text-[#7c6858]">{state.detail}</p>
        </div>

        <div className="flex w-full flex-wrap gap-2 sm:w-auto">
          {canStart && (
            <button
              type="button"
              onClick={openDialog}
              disabled={Boolean(phase)}
              aria-busy={Boolean(phase)}
              className={primaryButton}
            >
              {stage === "PAYMENT_FAILED" ? "Start a new sandbox payment" : "Start sandbox funding"}
            </button>
          )}

          {canResume && (
            <button
              type="button"
              onClick={openDialog}
              disabled={Boolean(phase)}
              aria-busy={Boolean(phase)}
              className={primaryButton}
            >
              Resume sandbox checkout
            </button>
          )}

          {!eligible && !state.funded && (
            <button type="button" disabled className={secondaryButton}>
              Funding unavailable
            </button>
          )}

          {state.funded && (
            <span className="inline-flex min-h-11 items-center rounded-xl border border-[#a7f3d0] bg-[#ecfdf5] px-4 text-sm font-bold text-[#047857]">
              Funded
            </span>
          )}
        </div>
      </div>

      {phaseText && (
        <p role="status" className="mt-3 text-sm font-semibold text-[#7c6858]">
          {phaseText}
        </p>
      )}

      {feedback && (
        <div
          role={feedback.type === "error" ? "alert" : "status"}
          className={`mt-3 rounded-xl border px-4 py-3 text-sm font-semibold ${alertTone}`}
        >
          <p className="font-black">{feedback.title}</p>
          <p className="mt-1">{feedback.message}</p>
        </div>
      )}

      <p className="mt-3 text-xs font-semibold text-[#9b7a64]">{SANDBOX_NOTE}</p>

      {checkout && (
        <div
          role="presentation"
          className="fixed inset-0 z-50 flex items-end justify-center bg-[#24130c]/50 p-4 sm:items-center"
          onClick={closeCheckout}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-busy={Boolean(phase)}
            tabIndex={-1}
            onKeyDown={onDialogKeyDown}
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-lg rounded-[2rem] border border-[#e4d7c9] bg-[#fffdf9] p-5 shadow-2xl sm:p-6"
          >
            <p className="text-xs font-black uppercase tracking-[0.16em] text-[#9b7a64]">
              Sandbox checkout
            </p>

            <h3 id={titleId} className="mt-2 text-2xl font-black tracking-[-0.04em] text-[#24130c]">
              Fund “{milestone.title}”
            </h3>

            <dl className="mt-5 grid gap-3 rounded-2xl border border-[#eadfd2] bg-[#fffaf3] p-4 sm:grid-cols-2">
              <div>
                <dt className="text-xs font-bold text-[#806049]">Amount</dt>
                <dd className="mt-1 text-lg font-black text-[#24130c]">
                  {formatCurrency(Number(checkout.amount))}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-bold text-[#806049]">Currency</dt>
                <dd className="mt-1 text-sm font-black text-[#24130c]">{checkout.currency}</dd>
              </div>
            </dl>

            <p className="mt-4 text-sm leading-6 text-[#7c6858]">
              Paying issues a signed sandbox receipt, and TrustOnes verifies it before the
              milestone is funded. {SANDBOX_NOTE}
            </p>

            <div className="mt-5 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={closeCheckout}
                disabled={Boolean(phase)}
                className={secondaryButton}
              >
                Cancel checkout
              </button>

              <button
                ref={payRef}
                type="button"
                onClick={payAndVerify}
                disabled={Boolean(phase)}
                aria-busy={Boolean(phase)}
                className={primaryButton}
              >
                {phase === "paying"
                  ? "Opening checkout…"
                  : phase === "verifying"
                    ? "Verifying…"
                    : "Pay " + formatCurrency(Number(checkout.amount)) + " (sandbox)"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
