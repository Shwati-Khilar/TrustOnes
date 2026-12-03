"use client";
import { EvidenceList,EvidencePicker,useEvidenceSelection } from "@/components/marketplace/EvidenceFiles";

import { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  CalendarDays,
  IndianRupee,
  Loader2,
} from "lucide-react";


const categories = [
  "Development",
  "Design",
  "Marketing",
  "Writing",
  "Data & AI",
  "Other",
];

export default function EditProjectPage({ params }) {
  const { projectId } = use(params);

  const router = useRouter();
  const selection=useEvidenceSelection();
  const [references,setReferences]=useState([]);

  const [originalDeadline, setOriginalDeadline] = useState("");
  const [formData, setFormData] = useState({
    title: "",
    description: "",
    skills: "",
    category: "",
    budget: "",
    deadline: "",
  });

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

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

        const project = data.project;
        setOriginalDeadline(project.deadline);
        setReferences(project.evidence || []);

        setFormData({
          title: project.title,
          description: project.description,
          skills: project.skills.join(", "),
          category: project.category,
          budget: project.budget,

          // Converts ISO timestamp into YYYY-MM-DD
          // required by <input type="date">
          deadline: new Date(project.deadline)
            .toISOString()
            .split("T")[0],
        });
      } catch (error) {
        setError(error.message);
      } finally {
        setLoading(false);
      }
    }

    fetchProject();
  }, [projectId]);

  function handleChange(event) {
    const { name, value } = event.target;

    setFormData((current) => ({
      ...current,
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

      const response = await selection.submit(`/api/projects/${projectId}`,"PATCH",{
        title: formData.title,
        description: formData.description,
        category: formData.category,
        skills: formData.skills.split(",").map(s=>s.trim()).filter(Boolean),
        budget: formData.budget,
        deadline: originalDeadline.slice(0,10) === formData.deadline ? originalDeadline : formData.deadline,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.message || "Unable to update project."
        );
      }

      router.push(`/client/projects/${projectId}`);
      router.refresh();
    } catch (error) {
      setError(error.message);
    } finally {
      setSubmitting(false);
    }
  }

  const today = new Date().toISOString().split("T")[0];

  if (loading) {
    return (
      <>
        <section>
          <div className="p-6 text-[#6f2e1c]">
            Loading project...
          </div>
        </section>
      </>
    );
  }

  return (
    <>
      <section>
        <div className="mx-auto max-w-5xl space-y-5">
          <button
            type="button"
            onClick={() =>
              router.push(`/client/projects/${projectId}`)
            }
            className="mb-1 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-[#6f2e1c] hover:text-[#24130c]"
          >
            <ArrowLeft size={18} />

            Back to Project
          </button>

          <section className="rounded-[2rem] bg-gradient-to-br from-[#35170f] to-[#7c341d] p-6 text-white shadow-xl shadow-[#7c341d]/20">
            <span className="inline-flex rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-[#f4b454]">
              PROJECT MANAGEMENT
            </span>

            <h1 className="mt-5 text-3xl font-black tracking-[-0.05em] sm:text-4xl">
              Edit Project
            </h1>

            <p className="mt-2 max-w-2xl text-sm leading-6 text-[#f6e3d1]">
              Update the project&apos;s basic information, budget,
              category and deadline.
            </p>
          </section>

          <form
            onSubmit={handleSubmit}
            className="rounded-[2rem] border border-[#eadfd2] bg-white/80 p-6 shadow-sm"
          >
          <EvidenceList files={references} title="Saved reference files"/>
          <EvidencePicker selection={selection} brief disabled={submitting} existing={references.length}/>
          <label className="block text-sm font-bold text-[#5d4536]">Required skills<input name="skills" value={formData.skills} onChange={handleChange} className="mt-1.5 w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm"/></label>
            {error && (
              <div className="mb-6 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">
                {error}
              </div>
            )}

            <div className="space-y-5">
              <div>
                <label
                  htmlFor="title"
                  className="mb-1.5 block text-sm font-bold text-[#5d4536]"
                >
                  Project Title
                </label>

                <input
                  id="title"
                  name="title"
                  value={formData.title}
                  onChange={handleChange}
                  required
                  maxLength={120}
                  className="w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
                />
              </div>

              <div>
                <label
                  htmlFor="description"
                  className="mb-1.5 block text-sm font-bold text-[#5d4536]"
                >
                  Project Description
                </label>

                <textarea
                  id="description"
                  name="description"
                  value={formData.description}
                  onChange={handleChange}
                  required
                  maxLength={8000}
                  rows={7}
                  className="w-full resize-none rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
                />

                <p className="mt-2 text-right text-xs text-[#806049]">
                  {formData.description.length}/8000
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div>
                  <label
                    htmlFor="category"
                    className="mb-1.5 block text-sm font-bold text-[#5d4536]"
                  >
                    Category
                  </label>

                  <select
                    id="category"
                    name="category"
                    value={formData.category}
                    onChange={handleChange}
                    required
                    className="w-full rounded-xl border border-[#eadfd2] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#6f2e1c]"
                  >
                    {Array.from(new Set([...categories, formData.category].filter(Boolean))).map((category) => (
                      <option
                        key={category}
                        value={category}
                      >
                        {category}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="budget"
                    className="mb-1.5 block text-sm font-bold text-[#5d4536]"
                  >
                    Budget
                  </label>

                  <div className="relative">
                    <IndianRupee
                      size={18}
                      className="absolute left-4 top-1/2 -translate-y-1/2 text-[#806049]"
                    />

                    <input
                      id="budget"
                      name="budget"
                      type="number"
                      value={formData.budget}
                      onChange={handleChange}
                      required
                      min="0.01"
                      step="0.01"
                      className="w-full rounded-xl border border-[#eadfd2] bg-white py-2.5 pl-10 pr-3.5 text-sm outline-none focus:border-[#6f2e1c]"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="deadline"
                    className="mb-1.5 block text-sm font-bold text-[#5d4536]"
                  >
                    Deadline
                  </label>

                  <div className="relative">
                    <CalendarDays
                      size={18}
                      className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[#806049]"
                    />

                    <input
                      id="deadline"
                      name="deadline"
                      type="date"
                      min={today}
                      value={formData.deadline}
                      onChange={handleChange}
                      required
                      className="w-full rounded-xl border border-[#eadfd2] bg-white py-2.5 pl-10 pr-3.5 text-sm outline-none focus:border-[#6f2e1c]"
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-3 border-t border-[#eadfd2] pt-5">
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  router.push(`/client/projects/${projectId}`)
                }
                className="inline-flex h-11 items-center justify-center rounded-xl border border-[#eadfd2] px-5 text-sm font-black text-[#6f2e1c] transition hover:bg-[#fff7ed]"
              >
                Cancel
              </button>

              <button
                type="submit"
                disabled={submitting}
                className="inline-flex h-11 min-w-40 items-center justify-center gap-2 rounded-xl bg-[#6f2e1c] px-5 text-sm font-black text-white transition hover:bg-[#5b2416] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {submitting ? (
                  <>
                    <Loader2
                      size={18}
                      className="animate-spin"
                    />
                    Saving...
                  </>
                ) : (
                  "Save Changes"
                )}
              </button>
            </div>
          </form>
        </div>
      </section>
    </>
  );
}