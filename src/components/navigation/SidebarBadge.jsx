// One sidebar badge for both portals, so the count treatment and its styling can
// never drift apart. A zero, negative or missing count renders nothing, and a
// large count is capped instead of widening the sidebar.
export function formatBadge(value) {
  const count = Math.floor(Number(value) || 0);

  if (count <= 0) return "";
  if (count > 99) return "99+";

  return String(count);
}

export default function SidebarBadge({ count, active = false }) {
  const label = formatBadge(count);

  if (!label) return null;

  return (
    <span
      className={`flex h-6 min-w-6 items-center justify-center rounded-full px-2 text-[11px] font-black ${
        active ? "bg-white/20 text-white" : "bg-[#eadfd2] text-[#7a4a34]"
      }`}
    >
      {label}
    </span>
  );
}
