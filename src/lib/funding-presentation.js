// One vocabulary for the sandbox funding lifecycle, shared by the server payloads
// and both portals. Nothing here reads the provider or decides funding on its own:
// every value is derived from the milestone and funding records the API returned.
export const FUNDING_STATE = {
  AWAITING_FUNDING: "AWAITING_FUNDING",
  PAYMENT_PENDING: "PAYMENT_PENDING",
  PAYMENT_INITIATED: "PAYMENT_INITIATED",
  PAYMENT_FAILED: "PAYMENT_FAILED",
  FUNDED: "FUNDED",
};

// Funding records that mean money is locked. Mirrors FUNDED_FUNDING_STATUSES on the
// server; kept here so a browser can read a status without importing server code.
const FUNDED_STATUSES = [
  "FUNDED_LOCKED",
  "UNDER_REVIEW",
  "REVISION_REQUESTED",
  "RELEASED",
  "PARTIALLY_RELEASED",
  "REFUND_PENDING",
  "REFUNDED",
  "DISPUTED",
];

// Milestone states in which the backend lets a freelancer submit work.
const SUBMITTABLE_MILESTONE_STATUSES = ["IN_PROGRESS", "REJECTED"];

export function isFundedStatus(status) {
  return FUNDED_STATUSES.includes(String(status || ""));
}

export function fundingStage(milestone) {
  const funding = milestone?.funding;
  if (!funding) return FUNDING_STATE.AWAITING_FUNDING;
  if (isFundedStatus(funding.status)) return FUNDING_STATE.FUNDED;
  if (funding.status === "UNFUNDED") return FUNDING_STATE.AWAITING_FUNDING;

  const payments = Array.isArray(funding.payments) ? funding.payments : [];
  const live = payments.find((payment) =>
    ["CREATED", "AUTHORIZED", "CAPTURED"].includes(payment?.status)
  );

  if (live) {
    return live.hasProviderOrder
      ? FUNDING_STATE.PAYMENT_INITIATED
      : FUNDING_STATE.PAYMENT_PENDING;
  }

  if (payments.some((payment) => payment?.status === "FAILED")) {
    return FUNDING_STATE.PAYMENT_FAILED;
  }

  return FUNDING_STATE.PAYMENT_PENDING;
}

const COPY = {
  AWAITING_FUNDING: {
    label: "Awaiting funding",
    detail: "Fund this milestone to unlock work. No money moves until a sandbox payment is verified.",
    tone: "border-[#e2e8f0] bg-[#f8fafc] text-[#475569]",
    canStart: true,
    canResume: false,
  },
  PAYMENT_PENDING: {
    label: "Payment pending",
    detail:
      "The provider has not confirmed an order for this milestone. A previous request must be reconciled before starting again.",
    tone: "border-[#fde68a] bg-[#fffbeb] text-[#b45309]",
    canStart: false,
    canResume: false,
  },
  PAYMENT_INITIATED: {
    label: "Payment initiated",
    detail:
      "A sandbox order exists. Open checkout to pay and verify it; the milestone stays blocked until then.",
    tone: "border-[#fde68a] bg-[#fffbeb] text-[#b45309]",
    canStart: false,
    canResume: true,
  },
  PAYMENT_FAILED: {
    label: "Payment failed",
    detail: "The last sandbox attempt did not succeed and nothing was charged. Start a new attempt.",
    tone: "border-[#fecaca] bg-[#fef2f2] text-[#b91c1c]",
    canStart: true,
    canResume: false,
  },
  FUNDED: {
    label: "Funded",
    detail: "Sandbox escrow is locked for this milestone. Work can proceed.",
    tone: "border-[#a7f3d0] bg-[#ecfdf5] text-[#047857]",
    canStart: false,
    canResume: false,
  },
};

export function fundingStageCopy(stage) {
  return COPY[stage] || COPY.AWAITING_FUNDING;
}

export function fundingView(milestone) {
  const stage = fundingStage(milestone);
  const copy = COPY[stage];
  const funded = stage === FUNDING_STATE.FUNDED;
  const status = String(milestone?.status || "PENDING");

  return {
    stage,
    label: copy.label,
    detail: copy.detail,
    tone: copy.tone,
    canStart: copy.canStart,
    canResume: copy.canResume,
    funded,
    // Work only unlocks from the trusted milestone + funding state.
    workUnlocked: funded && status !== "PENDING",
    canSubmit: funded && SUBMITTABLE_MILESTONE_STATUSES.includes(status),
  };
}

// Turns any backend or transport failure into a visible, actionable message. The
// server message is only used when it adds information; no code path returns an
// empty string.
export function fundingErrorCopy(result) {
  if (result?.network) {
    return {
      title: "Network interrupted",
      message:
        "We could not reach TrustOnes. Nothing was charged. Check your connection and try again.",
      retryable: true,
    };
  }

  const status = Number(result?.status || 0);
  const code = String(result?.code || "");
  const serverMessage = typeof result?.message === "string" ? result.message.trim() : "";

  const messages = {
    ALREADY_FUNDED: {
      title: "Already funded",
      message: "This milestone is already funded. Refresh the page to see the current state.",
      retryable: false,
    },
    PAYMENT_RECONCILIATION_REQUIRED: {
      title: "Payment needs reconciliation",
      message:
        "A previous order request has no confirmed outcome and must be reconciled first: starting another order could charge twice, so it is blocked.",
      retryable: false,
    },
    PAYMENT_CONFLICT: {
      title: "Another attempt is in progress",
      message: "A funding attempt changed while you were working. Refresh and try again.",
      retryable: true,
    },
    PAYMENT_ORDER_MISMATCH: {
      title: "Payment does not match",
      message: "This payment belongs to a different order. Nothing was funded.",
      retryable: true,
    },
    PAYMENT_ALREADY_USED: {
      title: "Payment already used",
      message: "This sandbox payment is already recorded against another attempt. Start a fresh order.",
      retryable: true,
    },
    PAYMENT_AMOUNT_MISMATCH: {
      title: "Amount mismatch",
      message: "The paid amount did not match this milestone. Nothing was funded.",
      retryable: true,
    },
    PAYMENT_CURRENCY_MISMATCH: {
      title: "Currency mismatch",
      message: "The payment currency did not match this milestone. Nothing was funded.",
      retryable: true,
    },
    PAYMENT_NOT_CAPTURED: {
      title: "Payment not captured",
      message: "The sandbox provider has not captured this payment, so the milestone stays unfunded.",
      retryable: true,
    },
    PAYMENT_SIGNATURE_INVALID: {
      title: "Payment could not be verified",
      message: "The sandbox receipt was not accepted. Nothing was funded.",
      retryable: true,
    },
    PAYMENT_NOT_FOUND: {
      title: "Payment not found",
      message: "The sandbox provider does not recognise this payment. Start a new checkout.",
      retryable: true,
    },
    NO_PAYMENT_TO_VERIFY: {
      title: "No payment started",
      message: "Start a sandbox payment before opening checkout.",
      retryable: true,
    },
    PAYMENT_PROVIDER_REJECTED: {
      title: "Order rejected",
      message:
        serverMessage || "The sandbox provider rejected the order. Nothing was charged; try again.",
      retryable: true,
    },
    PAYMENT_STATUS_UNKNOWN: {
      title: "Order status unknown",
      message:
        "The sandbox provider did not confirm the order. The attempt is held so a second order cannot be created.",
      retryable: true,
    },
    SANDBOX_SIMULATION_UNAVAILABLE: {
      title: "Checkout unavailable",
      message: "The configured provider does not offer a sandbox checkout. Contact the project owner.",
      retryable: false,
    },
    SANDBOX_PAYMENT_FAILED: {
      title: "Checkout failed",
      message: "The sandbox checkout could not be opened. Nothing was charged; try again.",
      retryable: true,
    },
    PAYMENT_VERIFICATION_FAILED: {
      title: "Verification failed",
      message: "TrustOnes could not verify the payment. Nothing was funded; try again.",
      retryable: true,
    },
    UNAUTHORIZED: {
      title: "Session expired",
      message: "Sign in again to continue funding this milestone.",
      retryable: false,
    },
    FORBIDDEN: {
      title: "Not allowed",
      message: "Only the project's client can fund this milestone.",
      retryable: false,
    },
  };

  if (messages[code]) return messages[code];

  if (status === 401) {
    return messages.UNAUTHORIZED;
  }
  if (status === 403) {
    return messages.FORBIDDEN;
  }
  if (status === 503) {
    return {
      title: "Sandbox unavailable",
      message:
        serverMessage || "The sandbox payment service is unavailable right now. Try again shortly.",
      retryable: true,
    };
  }
  if (!status || status >= 500) {
    return {
      title: "Something went wrong",
      message: serverMessage || "The funding request failed. Nothing was charged; try again.",
      retryable: true,
    };
  }

  return {
    title: "Funding could not continue",
    message: serverMessage || "The request was refused. Refresh the page and try again.",
    retryable: status >= 400 && status < 500,
  };
}
