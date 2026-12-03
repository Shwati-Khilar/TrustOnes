import { projectDate } from "@/lib/project-presentation";

export default function ProjectSummaryCard({ formData }) {
  return (
    <div className="h-fit rounded-[2rem] border border-[#eadfd2] bg-white/80 p-6 shadow-sm sticky top-24">

      <h2 className="mb-5 text-xl font-black tracking-[-0.03em] text-[#24130c]">
        Project Summary
      </h2>

      <div className="space-y-4">

        <Summary title="Status" value="DRAFT" />

        <Summary
          title="Category"
          value={formData.category || "Not Selected"}
        />

        <Summary
          title="Budget"
          value={formData.budget ? `₹${Number(formData.budget).toLocaleString("en-IN")}` : "₹0"}
        />

        <Summary
          title="Deadline"
          value={formData.deadline ? projectDate(formData.deadline) : "Not selected"}
        />

        <Summary
          title="Project Title"
          value={formData.title || "Untitled Project"}
        />

      </div>

    </div>
  );
}

function Summary({ title, value }) {
  return (
    <div className="border-b border-[#F2E7DB] pb-4 last:border-none last:pb-0">
      <p className="text-xs font-bold uppercase tracking-[0.14em] text-[#806049]">{title}</p>

      <p className="mt-1 text-sm font-black text-[#24130c] break-words">
        {value}
      </p>
    </div>
  );
}