import Link from 'next/link';

export function Shell({ title, children, wide = false }: { title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <main className={`mx-auto px-4 py-10 ${wide ? 'max-w-4xl' : 'max-w-md'}`}>
      <div className="mb-6 flex items-center justify-between">
        <Link href="/" className="brand text-xl font-bold">
          MediSlot
        </Link>
      </div>
      <h1 className="mb-5 text-3xl font-bold">{title}</h1>
      {children}
    </main>
  );
}

export function Field({
  label,
  name,
  type = 'text',
  required = true,
  autoComplete,
  inputMode,
  maxLength,
  defaultValue,
  pattern,
}: {
  label: string;
  name: string;
  type?: string;
  required?: boolean;
  autoComplete?: string;
  inputMode?: 'numeric' | 'text' | 'email' | 'tel';
  maxLength?: number;
  defaultValue?: string;
  pattern?: string;
}) {
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <input
        id={name}
        name={name}
        type={type}
        required={required}
        autoComplete={autoComplete}
        inputMode={inputMode}
        maxLength={maxLength}
        defaultValue={defaultValue}
        pattern={pattern}
      />
    </div>
  );
}
