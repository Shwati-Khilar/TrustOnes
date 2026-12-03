"use client";
import { EvidencePicker,useEvidenceSelection } from "@/components/marketplace/EvidenceFiles";

import { useState } from "react";
import { useRouter } from "next/navigation";
import ProjectSummaryCard from "./ProjectSummaryCard";

export default function ProjectsForm() {
  const selection=useEvidenceSelection();
  const router = useRouter();

  const [formData, setFormData] = useState({
    title: "",
    description: "",
    category: "",
    skills: "",
    visibility: "PRIVATE",
    budget: "",
    deadline: "",
  });

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  function handleChange(event) {
    const { name, value } = event.target;

    setFormData((previous) => ({
      ...previous,
      [name]: value,
    }));

    if (error) {
      setError("");
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();

    if (submitting) {
      return;
    }

    try {
      setSubmitting(true);
      setError("");

      const response = await selection.submit("/api/projects","POST",{
        title: formData.title,
        description: formData.description,
        category: formData.category,
        skills: formData.skills.split(",").map(s => s.trim()).filter(Boolean),
        visibility: formData.visibility,
        budget: formData.budget,
        deadline: formData.deadline,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.message || "Unable to create project."
        );
      }

      // Project created successfully
      router.push(`/client/projects/${data.project.id}`);
    } catch (error) {
      console.error("CREATE_PROJECT_ERROR", error);
      setError(error.message);
    } finally {
      setSubmitting(false);
    }
  }

  function handleCancel() {
    router.push("/client/projects");
  }

  return (
    <div className="mx-auto max-w-[1480px] space-y-5">

      <div>
        <p className="text-sm font-bold uppercase tracking-[0.18em] text-[#7c6858]">
          PROJECT CREATION
        </p>

        <h1 className="mt-2 text-3xl font-black tracking-[-0.05em] text-[#24130c] sm:text-4xl">
          Create a new project
        </h1>

        <p className="mt-2 max-w-2xl text-sm leading-6 text-[#7c6858]">
          Describe your project clearly so freelancers can send better
          proposals.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">

        <form
          onSubmit={handleSubmit}
          className="xl:col-span-2 rounded-[2rem] border border-[#eadfd2] bg-white/80 p-6 shadow-sm"
        >

          <h2 className="mb-5 text-xl font-black tracking-[-0.03em] text-[#24130c]">
            Project Information
          </h2>

          {error && (
            <div className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">
              {error}
            </div>
          )}

          {/* Title */}
          <div className="mb-6">
            <label htmlFor="project-title" className="block mb-1.5 text-sm font-bold text-[#5d4536]">
              Project Title
            </label>

            <input
              id="project-title" name="title"
              value={formData.title}
              onChange={handleChange}
              required
              maxLength={120}
              placeholder="Example: Build an Ecommerce Website"
              className="w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
            />
          </div>

          {/* Description */}
          <div className="mb-6">
            <label htmlFor="project-description" className="block mb-1.5 text-sm font-bold text-[#5d4536]">
              Description
            </label>

            <textarea
              rows={7} maxLength={8000} aria-describedby="description-help"
              id="project-description" name="description"
              value={formData.description}
              onChange={handleChange}
              required
              placeholder="Describe the work, requirements and deliverables…"
              className="w-full resize-y rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
            />
          </div>

          <p id="description-help" className="-mt-4 mb-5 text-xs text-[#715c4d]">Use headings, lists or emphasis to structure your brief. Set the project deadline in the date field.</p>
          {/* Category / Budget / Deadline */}
          <div className="grid gap-4 md:grid-cols-3">

            <div>
              <label htmlFor="project-category" className="block mb-1.5 text-sm font-bold text-[#5d4536]">
                Category
              </label>

              <select
                id="project-category" name="category"
                value={formData.category}
                onChange={handleChange}
                required
                className="w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
              >
                <option value="">Choose</option>
                <option value="Development">Development</option>
                <option value="Design">Design</option>
                <option value="AI">AI</option>
                <option value="Marketing">Marketing</option>
                <option value="Writing">Writing</option>
                <option value="Mobile">Mobile</option>
              </select>
            </div>

            <div>
              <label htmlFor="project-budget" className="block mb-1.5 text-sm font-bold text-[#5d4536]">
                Budget (₹)
              </label>

              <input
                type="number"
                id="project-budget" name="budget"
                value={formData.budget}
                onChange={handleChange}
                required
                min="0.01" step="0.01"
                placeholder="5000"
                className="w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
              />
            </div>

            <div>
              <label htmlFor="project-deadline" className="block mb-1.5 text-sm font-bold text-[#5d4536]">
                Deadline
              </label>

              <input
                type="date"
                id="project-deadline" name="deadline"
                value={formData.deadline}
                onChange={handleChange}
                required
                className="w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
              />
            </div>

          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <label className="text-sm font-bold text-[#5d4536]">Project visibility<select name="visibility" className="mt-1.5 w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm" value={formData.visibility} onChange={handleChange}>
              <option value="PRIVATE">Private invitations</option><option value="PUBLIC">Public discovery</option>
            </select></label>
            <label className="text-sm font-bold text-[#5d4536]">Required skills<input name="skills" placeholder="Design, React" value={formData.skills} onChange={handleChange} className="mt-1.5 w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm" /></label>
          </div>
          <EvidencePicker selection={selection} brief disabled={submitting}/>
            <p className="mt-3 text-sm">New projects are drafts until you publish them.</p>
          {/* Buttons */}
          <div className="flex justify-end gap-3 mt-6">

            <button
              type="button"
              onClick={handleCancel}
              disabled={submitting}
              className="inline-flex h-11 items-center justify-center rounded-xl border border-[#eadfd2] px-5 text-sm font-black text-[#6f2e1c] transition hover:bg-[#fff7ed] disabled:opacity-50"
            >
              Cancel
            </button>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex h-11 items-center justify-center rounded-xl bg-[#6f2e1c] px-5 text-sm font-black text-white transition hover:bg-[#5b2416] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? "Creating..." : "Create Project"}
            </button>

          </div>

        </form>

        <ProjectSummaryCard formData={formData} />

      </div>
    </div>
  );
}