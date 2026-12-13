import "../../src/styles/tailwind.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { fitWorkspaceIcon } from "../../src/api/covers";
import type { CoverConfig } from "../../src/api/types";
import { WorkspaceCardFace } from "../../src/components/app/WorkspaceCardFace";
import {
  ExploreCardFace,
  type ExploreFace,
} from "../../src/features/explore/ExploreCard";
import { IMAGE_ACCEPT } from "../../src/lib/fitImage";
import cells from "../../src/mocks/fixtures/covers/cells.jpg?url";
import hills from "../../src/mocks/fixtures/covers/hills.jpg?url";
import waves from "../../src/mocks/fixtures/covers/waves.jpg?url";

function photo(imageUrl: string): CoverConfig {
  return {
    asset: "sample",
    style: "image",
    color: "#465762",
    imageUrl,
    x: 0.5,
    y: 0.5,
  };
}

const workspace = {
  author: { name: "Kate Malone", avatarUrl: "/icons/avataaars-01.svg" },
  name: "Biology 101",
  fileCount: 12,
  privacy: "link" as const,
  tags: [{ value: "Cells" }, { value: "Genetics" }],
};
const samples: { heading: string; face: ExploreFace; cover: CoverConfig }[] = [
  {
    heading: "Question banks",
    face: {
      id: "bank",
      kind: "bank",
      name: "Waves and optics",
      line: "Question bank · 68 questions",
      author: { name: "Daniel Brooks", avatarUrl: "/icons/avataaars-06.svg" },
      question: {
        id: "wave-1",
        layout: "paper",
        labels: "letters",
        stem: [],
        parts: [
          {
            id: "part-1",
            blocks: [
              {
                type: "text",
                text: "Which property of a light wave determines its colour?",
              },
            ],
            marks: 1,
            answer: {
              type: "mcq",
              options: ["Amplitude", "Frequency", "Speed"],
              correct: [1],
            },
            solution: [],
          },
        ],
      },
    },
    cover: photo(waves),
  },
  {
    heading: "Quizzes",
    face: {
      id: "quiz",
      kind: "quiz",
      name: "Quadratic functions",
      line: "Quiz · 20 questions",
      author: { name: "Sofia Rivera", avatarUrl: "/icons/avataaars-07.svg" },
      preview: {
        kind: "quiz",
        questionCount: 20,
        first: {
          type: "mcq",
          stem: "What are the roots of x² − 5x + 6 = 0?",
          options: ["2 and 3", "−2 and −3"],
        },
      },
    },
    cover: { style: "symbols", color: "#3f5eaf", kind: "math" },
  },
  {
    heading: "Flashcards",
    face: {
      id: "cards",
      kind: "flashcards",
      name: "Japanese for beginners",
      line: "Flashcards · 42 cards",
      author: { name: "Aiko S.", avatarUrl: "/icons/avataaars-12.svg" },
      preview: { kind: "flashcards", cardCount: 42, first: { front: "山" } },
    },
    cover: photo(hills),
  },
];

function WorkspaceSample({ banner = false }: { banner?: boolean }) {
  return (
    <WorkspaceCardFace
      ownerId="ws_bio"
      workspace={workspace}
      cover={banner ? photo(cells) : undefined}
    />
  );
}

function Gallery() {
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState("");
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const icon = preview || hills;
  return (
    <main className="demo">
      <div className="sheet">
        <header>
          <div>
            <h1>Collection cards</h1>
            <p>
              Each pair shows the default card and the same item with a banner.
            </p>
          </div>
        </header>
        <div className="samples">
          <section>
            <h2>Workspaces</h2>
            <WorkspaceSample />
            <WorkspaceSample banner />
          </section>
          {samples.map(({ heading, face, cover }) => (
            <section key={face.id}>
              <h2>{heading}</h2>
              <div className="sample">
                <ExploreCardFace face={face} />
              </div>
              <div className="sample">
                <ExploreCardFace face={{ ...face, cover }} />
              </div>
            </section>
          ))}
        </div>
        <header className="lower">
          <div>
            <h2>Workspace icon</h2>
            <p>Used on the dashboard and in workspace pickers.</p>
          </div>
          <label>
            Try an icon
            <input
              type="file"
              accept={IMAGE_ACCEPT}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                setError("");
                try {
                  setPreview(URL.createObjectURL(await fitWorkspaceIcon(file)));
                } catch {
                  setError("Choose another image.");
                }
              }}
            />
          </label>
        </header>
        {error && <p role="alert">{error}</p>}
        <div className="contexts">
          <div className="context">
            <img
              alt=""
              style={{ width: 48, height: 48, borderRadius: 12 }}
              src={icon}
            />
            <div>
              <strong style={{ fontSize: 24 }}>Biology 101</strong>
              <p>3 topics · 12 files · 8 members</p>
            </div>
          </div>
          <div className="context picker">
            <div>
              <img alt="" src={icon} />
              Biology 101
            </div>
            <div>
              <img alt="" src="/icons/waves-02.svg" />
              English Literature
            </div>
          </div>
        </div>
        <details>
          <summary>Compare optional icon placements</summary>
          <div className="alternatives">
            {["Top corner", "Beside the title"].map((title, index) => (
              <section key={title}>
                <h2>{title}</h2>
                <div className={index ? "sample title" : "sample corner"}>
                  <WorkspaceSample banner />
                  <img className="badge" alt="" src={icon} />
                </div>
              </section>
            ))}
          </div>
        </details>
      </div>
    </main>
  );
}
createRoot(document.getElementById("demo")!).render(<Gallery />);
