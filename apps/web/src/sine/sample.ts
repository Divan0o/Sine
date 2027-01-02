const sizes = {
  small: [6, 500, 0],
  large: [20, 5000, 0],
  dense: [12, 5000, 1000],
} as const;

export function makeSample(size: keyof typeof sizes) {
  const [lanes, count, links] = sizes[size];
  const cards = Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    lane: index % lanes,
    round: 1 + Math.floor(index / lanes),
    done: index % 3 !== 0,
  }));
  const edges = Array.from({ length: links }, (_, index) => {
    const from = 1 + Math.floor((index * (count - lanes)) / links);
    return { from, to: from + 1 + (index % (lanes - 1)) };
  });
  return { lanes, cards, edges };
}
