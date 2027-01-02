import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { makeSample } from "./sample.ts";

function Sample({ data }: { data: ReturnType<typeof makeSample> }) {
  // A fixed first viewport for the shell comparison, without a scrolling runtime.
  const rows = Math.min(data.lanes, 6);
  const columns = 6;
  const visible = data.cards.slice(0, columns * data.lanes).filter((card) => card.lane < rows);
  const positions = new Map(visible.map((card) => [card.id, card]));
  return (
    <section data-cards={data.cards.length} data-edges={data.edges.length}>
      <p>
        {data.lanes} / {data.cards.length} / {data.edges.length}
      </p>
      <svg viewBox="0 0 1200 540" aria-hidden="true">
        {data.edges.map(({ from, to }) => {
          const a = positions.get(from);
          const b = positions.get(to);
          return a && b ? (
            <line
              key={from}
              x1={a.round * 200 - 100}
              y1={a.lane * 90 + 45}
              x2={b.round * 200 - 100}
              y2={b.lane * 90 + 45}
              stroke="currentColor"
            />
          ) : null;
        })}
        {visible.map((card) => (
          <g key={card.id} transform={`translate(${(card.round - 1) * 200} ${card.lane * 90})`}>
            <rect x="8" y="10" width="184" height="70" rx="12" />
            <text x="24" y="39">
              {card.lane + 1} / {card.round}
            </text>
            <text x="24" y="63">
              #{card.id} · {card.done ? "✓" : "…"}
            </text>
          </g>
        ))}
      </svg>
    </section>
  );
}

const mode = document.body.dataset.mode;
const data = mode === "small" || mode === "large" || mode === "dense" ? makeSample(mode) : null;
const root = createRoot(document.body);
flushSync(() =>
  root.render(
    <main>
      <h1>{document.title}</h1>
      <p>{document.body.dataset.caption}</p>
      {data && <Sample data={data} />}
    </main>,
  ),
);
