import { useId, type ReactNode } from "react";

interface SelectFieldProps {
  label: string;
  name: string;
  value: string;
  onChange(value: string): void;
  /** Takes the focus when the page opens. */
  first?: boolean;
  /** Its <option>s. */
  children: ReactNode;
}

/** A choice of a form, beside its TextFields. */
export function SelectField({ label, name, value, onChange, first, children }: SelectFieldProps) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-semibold">
        {label}
      </label>
      <select
        id={id}
        name={name}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoFocus={first}
        className="h-[46px] w-full truncate rounded-md border border-gray-500 bg-white px-3 text-base dark:bg-gray-900"
      >
        {children}
      </select>
    </div>
  );
}
