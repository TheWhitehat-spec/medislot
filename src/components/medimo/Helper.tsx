import { MedimoFace, type Mood } from './MedimoFigure';

/** Medimo giving a hand on an ordinary page. */
export function Helper({ title, children, mood }: { title: string; children: React.ReactNode; mood?: Mood }) {
  return (
    <div className="helper">
      <MedimoFace mood={mood} />
      <p>
        <strong>{title}</strong>
        {children}
      </p>
    </div>
  );
}
