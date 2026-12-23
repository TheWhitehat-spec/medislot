export type Mood = 'hello' | 'listening' | 'thinking' | 'writing' | 'happy' | 'concerned';

const MOUTH: Record<Mood, string> = {
  hello: 'M158 148 Q180 170 202 148',
  listening: 'M164 152 Q180 162 196 152',
  thinking: 'M168 154 H192',
  writing: 'M166 153 Q180 160 194 153',
  happy: 'M154 146 Q180 176 206 146',
  concerned: 'M164 158 Q180 148 196 158',
};

function Head({ mood }: { mood: Mood }) {
  return (
    <g className="medimo-head">
      <rect x="78" y="104" width="28" height="52" rx="14" fill="#1c9c8d" />
      <rect x="254" y="104" width="28" height="52" rx="14" fill="#1c9c8d" />
      <rect x="94" y="56" width="172" height="142" rx="64" fill="#f4fbf9" />
      <path d="M100 98 Q180 52 260 98" fill="none" stroke="#0f766e" strokeWidth="9" />
      <rect x="114" y="92" width="132" height="84" rx="40" fill="#06231f" />
      <g className="medimo-eyes" fill="#8cf5e1">
        <rect className="medimo-eye" x="144" y="112" width="17" height="27" rx="8.5" />
        <rect className="medimo-eye" x="199" y="112" width="17" height="27" rx="8.5" />
      </g>
      <path className="medimo-mouth" d={MOUTH[mood]} fill="none" stroke="#8cf5e1" strokeWidth="5" strokeLinecap="round" />
      {/* A doctor's head mirror. It doubles as Medimo's "thinking" light. */}
      <circle cx="180" cy="66" r="24" fill="#f2a516" />
      <circle cx="180" cy="66" r="15" fill="#ffd98a" />
      <circle className="medimo-light" cx="180" cy="66" r="6" fill="#0b3b36" />
    </g>
  );
}

function Arm({ d, hand }: { d: string; hand: [number, number] }) {
  return (
    <>
      <path d={d} fill="none" stroke="#c3dcd5" strokeWidth="46" strokeLinecap="round" />
      <path d={d} fill="none" stroke="#ffffff" strokeWidth="40" strokeLinecap="round" />
      <circle cx={hand[0]} cy={hand[1]} r="21" fill="#bfe3db" />
    </>
  );
}

/** Medimo, from the waist up. Decorative: everything he says is also text. */
export function MedimoFigure({ mood, className = '' }: { mood: Mood; className?: string }) {
  return (
    <svg className={`medimo medimo--${mood} ${className}`} viewBox="36 36 324 394" aria-hidden="true" focusable="false">
      <g className="medimo-body">
        <rect x="156" y="188" width="48" height="34" fill="#9fcfc5" />
        <path d="M88 440 V292 Q88 212 166 208 H194 Q272 212 272 292 V440 Z" fill="#ffffff" />
        <path d="M148 208 L180 276 L212 208 Z" fill="#1c9c8d" />
        <path d="M148 208 L122 236 L166 306 L180 276 Z" fill="#e0efeb" />
        <path d="M212 208 L238 236 L194 306 L180 276 Z" fill="#e0efeb" />
        <path d="M180 306 V440" stroke="#d2e5df" strokeWidth="3" />
        <path d="M216 338 H250 V366 Q250 374 242 374 H224 Q216 374 216 366 Z" fill="#edf6f3" stroke="#c3dcd5" strokeWidth="2.5" />
        <path d="M233 322 V346" stroke="#f2a516" strokeWidth="6" strokeLinecap="round" />
        <g fill="none" stroke="#0f766e" strokeWidth="7" strokeLinecap="round">
          <path d="M150 211 C136 268 150 300 180 304" />
          <path d="M210 211 C224 268 210 300 180 304" />
          <path d="M180 304 V332" />
        </g>
        <circle cx="180" cy="346" r="15" fill="#0f766e" />
        <circle cx="180" cy="346" r="7" fill="#8cf5e1" />
        <g className="medimo-write">
          <Arm d="M106 270 Q56 330 104 388" hand={[108, 392]} />
          <path d="M100 410 L128 364" stroke="#f2a516" strokeWidth="8" strokeLinecap="round" />
        </g>
        {mood === 'hello' || mood === 'happy' ? (
          <g className="medimo-wave">
            <Arm d="M254 272 Q318 300 322 230" hand={[323, 206]} />
          </g>
        ) : (
          <Arm d="M254 270 Q304 330 256 388" hand={[252, 392]} />
        )}
        <Head mood={mood} />
      </g>
    </svg>
  );
}

/** Just the face, for places where Medimo helps out in the margin. */
export function MedimoFace({ mood = 'listening', className = '' }: { mood?: Mood; className?: string }) {
  return (
    <svg className={`medimo medimo--${mood} ${className}`} viewBox="70 34 220 172" aria-hidden="true" focusable="false">
      <Head mood={mood} />
    </svg>
  );
}
