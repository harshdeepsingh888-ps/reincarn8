import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type Language = "typescript" | "python";

/** Each language's name, in the order of the tabs. */
export const LANGUAGE_NAMES: Readonly<Record<Language, string>> = { typescript: "TypeScript", python: "Python" };

const LANGUAGES = Object.keys(LANGUAGE_NAMES) as Language[];

/** The language last picked, so the next dialog opens on the same tab. */
let lastLanguage: Language = "typescript";

/** For tests: start the next dialog on TypeScript again. */
export function resetLanguage(): void {
  lastLanguage = "typescript";
}

export interface LanguageProps {
  language: Language;
  onLanguage(language: Language): void;
}

/** A dialog's language: one choice for all its code, kept for the next dialog until the page is reloaded. */
export function useLanguage(): LanguageProps {
  const [language, setLanguage] = useState<Language>(() => lastLanguage);
  return {
    language,
    onLanguage(next) {
      lastLanguage = next;
      setLanguage(next);
    },
  };
}

/**
 * TypeScript and Python tabs over `children`, the panel for the chosen language.
 * One stop for Tab, on the chosen tab; the arrow keys, Home and End choose another.
 */
export function LanguageTabs({ language, onLanguage, children }: LanguageProps & { children: ReactNode }) {
  const tabsId = useId();
  const tabs = useRef(new Map<Language, HTMLButtonElement>());

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    const at = LANGUAGES.indexOf(language);
    const last = LANGUAGES.length - 1;
    const targets: Record<string, number> = {
      ArrowRight: at === last ? 0 : at + 1,
      ArrowLeft: at === 0 ? last : at - 1,
      Home: 0,
      End: last,
    };
    const next = LANGUAGES[targets[event.key] ?? -1];
    if (next !== undefined) {
      event.preventDefault();
      onLanguage(next);
      tabs.current.get(next)?.focus();
    }
  }

  return (
    <div>
      <div role="tablist" aria-label="Language" onKeyDown={onKeyDown} className="flex gap-1 border-b border-gray-200 dark:border-gray-800">
        {LANGUAGES.map((key) => (
          <button
            key={key}
            ref={(tab) => {
              if (tab !== null) {
                tabs.current.set(key, tab);
              }
              return () => void tabs.current.delete(key);
            }}
            type="button"
            role="tab"
            tabIndex={language === key ? 0 : -1}
            id={`${tabsId}-${key}`}
            aria-selected={language === key}
            aria-controls={`${tabsId}-panel`}
            onClick={() => onLanguage(key)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${
              language === key
                ? "border-indigo-600 font-medium text-indigo-700 dark:border-indigo-400 dark:text-indigo-300"
                : "border-transparent text-gray-600 hover:text-gray-900 dark:text-gray-400"
            }`}
          >
            {LANGUAGE_NAMES[key]}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${language}`} className="space-y-3 pt-3">
        {children}
      </div>
    </div>
  );
}
