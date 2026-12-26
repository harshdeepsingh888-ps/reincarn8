import type { ReactNode } from "react";

/** The picture, in public/ of both builds, on its ink square: 36px in the header, `large` 44px. */
export function Mark({ large = false }: { large?: boolean }) {
  return (
    <span
      className={`flex shrink-0 items-center justify-center rounded-[6px] bg-ink ${large ? "size-11" : "size-9"}`}
    >
      <img src={`${import.meta.env.BASE_URL}mark-216.webp`} alt="" className={large ? "size-9" : "size-7"} />
    </span>
  );
}

/** The mark and the name, for the link that starts every header. */
export function Logo() {
  return (
    <>
      <Mark />
      <span className="font-wordmark text-[23px] leading-none font-semibold tracking-[-0.02em]">
        Reincarn<span className="text-[#e0500f] dark:text-go">8</span>
      </span>
    </>
  );
}

export const logoLinkClass = "flex shrink-0 items-center gap-2.5";

/** The bar that stays over every page, and the tape under it. Together they are --header high (look/look.css). */
export function PageHeader({ children }: { children: ReactNode }) {
  return (
    <header className="sticky top-0 z-20 bg-white dark:bg-gray-950">
      <div className="mx-auto flex h-14 max-w-[1600px] items-center gap-2 px-4 sm:gap-4">{children}</div>
      <div aria-hidden="true" className="stripes" />
    </header>
  );
}
