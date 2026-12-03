"use client";
import Link from "next/link";

// The shared mobile menu. Each portal lists only pages that exist for its own
// role, in the same order as its desktop sidebar.
const portalRoutes = {
  freelancer: [
    ["Dashboard", "dashboard"],
    ["Projects", "projects"],
    ["Discover projects", "discover"],
    ["Invitations and proposals", "invites"],
    ["Deal rooms", "deal-rooms"],
    ["Profile", "profile"],
    ["Settings", "settings"],
  ],
  client: [
    ["Dashboard", "dashboard"],
    ["Freelancers", "freelancers"],
    ["Projects", "projects"],
    ["Invitations and proposals", "offers"],
    ["Deal rooms", "deal-rooms"],
    ["Messages", "messages"],
    ["Disputes", "disputes"],
    ["Wallet", "escrow"],
    ["Reviews", "reviews"],
    ["Notifications", "notifications"],
    ["Create project", "projects/create"],
    ["Profile", "profile"],
    ["Settings", "settings"],
  ],
};

export default function MobileMarketNav({ portal }) {
  const routes = portalRoutes[portal] || portalRoutes.freelancer;

  return <details className="relative lg:hidden"><summary className="cursor-pointer rounded-xl border border-[#eadfd2] bg-white px-3 py-2 text-sm font-bold">Menu</summary>
    <nav className="absolute left-0 z-30 mt-1 w-56 rounded-xl border border-[#eadfd2] bg-white p-2 shadow-lg">
      {routes.map(([label,path])=><Link key={path} className="block rounded-lg p-2 hover:bg-[#fff7ed]" href={"/"+portal+"/"+path} onClick={e=>e.currentTarget.closest("details")?.removeAttribute("open")}>{label}</Link>)}
    </nav></details>;
}
