// One vocabulary for milestone status across both portals. REJECTED is a client request for
// revision, not a cancelled delivery: the funding row moves to REVISION_REQUESTED, so both
// participants must read it the same way.
const MILESTONE_STATUS_LABELS = {
  PENDING: "Pending",
  IN_PROGRESS: "In progress",
  SUBMITTED: "Submitted",
  APPROVED: "Approved",
  REJECTED: "Revision requested",
};

// Colour follows the same meaning as the label: REJECTED is an actionable revision request
// (amber), never a failed delivery. Unknown values get a neutral tone, not the Pending tone,
// so a future enum value can never be presented as "Pending".
const MILESTONE_STATUS_TONES = {
  PENDING: "border-[#e2e8f0] bg-[#f8fafc] text-[#64748b]",
  IN_PROGRESS: "border-[#bfdbfe] bg-[#eff6ff] text-[#1d4ed8]",
  SUBMITTED: "border-[#ddd6fe] bg-[#f5f3ff] text-[#6d28d9]",
  APPROVED: "border-[#a7f3d0] bg-[#ecfdf5] text-[#047857]",
  REJECTED: "border-[#fde68a] bg-[#fffbeb] text-[#b45309]",
  REVISION_REQUESTED: "border-[#fde68a] bg-[#fffbeb] text-[#b45309]",
};

const UNKNOWN_MILESTONE_STATUS_TONE = "border-[#e2e8f0] bg-white text-[#475569]";

export function milestoneStatusTone(status) {
  return MILESTONE_STATUS_TONES[String(status || "")] || UNKNOWN_MILESTONE_STATUS_TONE;
}

export function milestoneStatusLabel(status) {
  const value = String(status || "PENDING");

  if (MILESTONE_STATUS_LABELS[value]) return MILESTONE_STATUS_LABELS[value];

  return value
    .split("_")
    .join(" ")
    .toLowerCase()
    .replace(/^./, (character) => character.toUpperCase());
}
