import type { Education } from "./types";

// Exactly ONE entry is `featured`. Distinctions are short tags; the stories behind
// them live in awards.ts and are linked by `awardId`. Certifications stay in awards.ts.
// `confirm` lists dates the owner has not confirmed yet: dev builds mark them TODO.
export const education: Education[] = [
  {
    id: "holberton",
    institution: "Holberton School Albania",
    logo: { src: "/assets/logos/holberton.png", width: 177, height: 192 },
    location: "Tirana, Albania",
    credential: "Machine Learning Specialization",
    start: "2026-09",
    end: "present",
    status: "in-progress",
    distinctions: [{ label: "AADF & AKPA scholarship", awardId: "holberton-ml-scholarship" }],
    coursework: ["Core machine learning", "Deep learning", "AI agents", "Generative AI"],
    // Owner, Nov 2026: White Lies was a Holberton team project (four members).
    relatedProjects: ["white-lies"],
    featured: false,
  },
  {
    id: "epoka",
    institution: "Epoka University",
    logo: { src: "/assets/logos/epoka.svg", width: 336, height: 43.98 },
    location: "Tirana, Albania",
    credential: "B.Sc. Software Engineering",
    start: "2023-10",
    end: "2026-06",
    status: "completed",
    grade: { value: 4.0, scaleMin: 0, scaleMax: 4, label: "GPA" },
    distinctions: [
      { label: "Rank #1 in program", awardId: "first-ranked-graduate" },
      { label: "High Honors" },
      { label: "100% scholarship", awardId: "epoka-full-scholarship" },
    ],
    // The brief named these "beloyal" and "worknest": the projects were published as Ritema and WorkTrezz.
    relatedProjects: ["ritema", "garbage-classifier", "worktrezz", "library-management-system"],
    featured: true,
  },
  {
    id: "high-school",
    institution: "Gjimnazi Babë Dudë Karbunara",
    location: "Berat, Albania",
    credential: "High School Diploma",
    start: "2020-09",
    end: "2023-06",
    status: "completed",
    grade: { value: 9.94, scaleMin: 0, scaleMax: 10, label: "Average" },
    distinctions: [
      { label: "Prime Minister's Gold Medal", awardId: "pm-gold-medal" },
      { label: "National olympiad winner", awardId: "national-olympiads" },
    ],
    featured: false,
  },
];
