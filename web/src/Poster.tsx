// Every event gets its own two-ink poster, drawn from its name. No image files, uploads or licences needed.
const INKS = [
  { paper: "#22384f", a: "#e9b44c", b: "#b33c27" }, // harbour night
  { paper: "#b33c27", a: "#f4eee2", b: "#22384f" }, // box-office red
  { paper: "#1d5a52", a: "#f1c27b", b: "#f4eee2" }, // bottle green
  { paper: "#e2ab3f", a: "#8f2e1d", b: "#1f1c25" }, // mustard
];

function hash(text: string) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

// Four motifs on a 90 x 120 sheet. `n` varies spacing and position so two events rarely look alike.
const MOTIFS = [
  // beams: stage lights crossing
  (a: string, b: string, n: number) => (
    <>
      {range(5).map((i) => <path key={i} d={`M${6 + i * 19.5} 120 L${(n % 30) + i * 14 - 12} 0 h14 Z`} fill={i % 2 ? b : a} opacity={0.82} />)}
      <circle cx={45} cy={88} r={13} fill={a} />
    </>
  ),
  // lanterns: hanging discs
  (a: string, b: string, n: number) => (
    <>
      {range(4).map((i) => {
        const y = 34 + ((n >> (i * 3)) % 6) * 9;
        const x = 14 + i * 21;
        return (
          <g key={i}>
            <path d={`M${x} 0V${y}`} stroke={i % 2 ? b : a} strokeWidth={1.5} />
            <ellipse cx={x} cy={y} rx={10} ry={13} fill={i % 2 ? b : a} />
            <path d={`M${x} ${y + 13}v9`} stroke={i % 2 ? b : a} strokeWidth={2.5} />
          </g>
        );
      })}
    </>
  ),
  // tide: a sun over waves
  (a: string, b: string, n: number) => (
    <>
      <circle cx={24 + (n % 5) * 10} cy={40} r={20} fill={a} />
      {range(5).map((i) => (
        <path key={i} d={`M-12 ${64 + i * 13} q 11 ${-11} 22 0 t 22 0 t 22 0 t 22 0 t 22 0`} fill="none" stroke={i % 2 ? a : b} strokeWidth={6} />
      ))}
    </>
  ),
  // sound: arcs spreading from a stage
  (a: string, b: string, n: number) => (
    <>
      {range(7).map((i) => <circle key={i} cx={45} cy={104} r={14 + i * (11 + (n % 3))} fill="none" stroke={i % 3 === 2 ? b : a} strokeWidth={4.5} />)}
      <rect x={0} y={104} width={90} height={16} fill={b} />
      <circle cx={45} cy={104} r={7} fill={a} />
    </>
  ),
];

export function Poster({ name }: { name: string }) {
  const n = hash(name);
  const ink = INKS[(n >>> 16) % INKS.length];
  return (
    <svg className="poster" viewBox="0 0 90 120" preserveAspectRatio="xMidYMid slice" aria-hidden="true" style={{ background: ink.paper }}>
      {MOTIFS[(n >>> 20) % MOTIFS.length](ink.a, ink.b, n >>> 12)}
    </svg>
  );
}
