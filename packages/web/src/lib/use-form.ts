import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";

import { AccountError } from "../api/account";

interface Problems {
  /** What is wrong with the whole form, or with something it does not show. */
  form: string | null;
  fields: Readonly<Record<string, string>>;
}

const NONE: Problems = { form: null, fields: {} };

/** A failed call's problems: beside the fields the form shows, and in one line for the rest. */
function problemsOf(error: unknown, shown: readonly string[]): Problems {
  if (!(error instanceof AccountError)) {
    return { form: "Something went wrong. Try again.", fields: {} };
  }
  const entries = Object.entries(error.fields);
  const beside = entries.filter(([field]) => shown.includes(field));
  const rest = entries.filter(([field]) => !shown.includes(field)).map(([, message]) => message);
  return {
    form: beside.length === 0 ? error.message : rest.length === 0 ? null : rest.join(" "),
    fields: Object.fromEntries(beside),
  };
}

export interface Form {
  /** For the <form>, so the first field with a problem can take the focus. */
  ref: RefObject<HTMLFormElement | null>;
  busy: boolean;
  problem: string | null;
  fieldProblems: Readonly<Record<string, string>>;
  onSubmit(event: FormEvent): void;
}

/** A form whose fields the server checks: `send` calls it, and what it refuses is said on the form. */
export function useForm(shown: readonly string[], send: () => Promise<void>): Form {
  const ref = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problems>(NONE);

  useEffect(() => {
    if (Object.keys(problems.fields).length > 0) {
      ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    }
  }, [problems]);

  async function submit() {
    setBusy(true);
    setProblems(NONE);
    try {
      await send();
    } catch (error) {
      setProblems(problemsOf(error, shown));
    } finally {
      setBusy(false);
    }
  }

  return {
    ref,
    busy,
    problem: problems.form,
    fieldProblems: problems.fields,
    onSubmit(event) {
      event.preventDefault();
      if (!busy) {
        void submit();
      }
    },
  };
}
