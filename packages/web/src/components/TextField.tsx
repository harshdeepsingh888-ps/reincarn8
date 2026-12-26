import { useId, useState, type ReactNode } from "react";

export interface TextFieldProps {
  label: string;
  /** The server's name for it, by which a problem with it comes back. */
  name: string;
  value: string;
  onChange(value: string): void;
  type?: "text" | "email" | "password";
  /** What the browser's password manager may fill in. */
  autoComplete: string;
  hint?: ReactNode;
  problem?: string;
  /** Takes the focus when the page opens. */
  first?: boolean;
}

/** A field with its label over it, and its hint or what is wrong with it below. A password can be shown. */
export function TextField({ label, name, value, onChange, type = "text", autoComplete, hint, problem, first }: TextFieldProps) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const about = problem ?? hint;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-4">
        <label htmlFor={id} className="text-sm font-semibold">
          {label}
        </label>
        {type === "password" && (
          <button
            type="button"
            aria-label={`${shown ? "Hide" : "Show"} ${label.toLowerCase()}`}
            aria-controls={id}
            onClick={() => setShown(!shown)}
            className="text-[13px] text-gray-600 underline underline-offset-2 dark:text-gray-400"
          >
            {shown ? "Hide" : "Show"}
          </button>
        )}
      </div>
      <input
        id={id}
        name={name}
        type={type === "password" && shown ? "text" : type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete={autoComplete}
        autoCapitalize={type === "text" ? undefined : "none"}
        spellCheck={false}
        autoFocus={first}
        aria-invalid={problem === undefined ? undefined : true}
        aria-describedby={about === undefined ? undefined : `${id}-about`}
        className={`h-[46px] w-full rounded-md border bg-white px-3 text-base dark:bg-gray-900 ${
          problem === undefined ? "border-gray-500" : "border-2 border-red-700 dark:border-red-300"
        }`}
      />
      {about !== undefined && (
        <div
          id={`${id}-about`}
          className={`text-[13px] leading-normal ${
            problem === undefined ? "text-gray-600 dark:text-gray-400" : "font-semibold text-red-700 dark:text-red-300"
          }`}
        >
          {about}
        </div>
      )}
    </div>
  );
}

/** What is wrong with a whole form. */
export function FormProblem({ children }: { children: string | null }) {
  if (children === null) {
    return null;
  }
  return (
    <p role="alert" className="rounded-md bg-coral px-3.5 py-2.5 text-[15px] font-semibold text-ink">
      {children}
    </p>
  );
}
