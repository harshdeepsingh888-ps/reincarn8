import { APP_URL } from "../../lib/site";

/**
 * A sleeping server's host answers many requests with a 502 at once, and
 * starts nothing. Asking again within seconds starts it.
 */
export const ASK_EVERY_MS = 4_000;
export const ASK_FOR_MS = 120_000;

/** A small picture that every version of the app serves (public/). */
const PICTURE = "icon-180.png";

/**
 * Asks for the hosted app's icon until it comes: a page of another site can
 * tell that a picture loaded, but not what a fetch was answered. After
 * ASK_FOR_MS it asks no more; an answer to an earlier request still counts.
 * Returns what stops it.
 */
export function askUntilAwake(onAwake: () => void, onSilent: () => void): () => void {
  let over = false;
  const stop = () => {
    over = true;
    clearInterval(asking);
    clearTimeout(end);
  };
  const ask = () => {
    const picture = new Image();
    picture.onload = () => {
      if (over) return;
      stop();
      onAwake();
    };
    picture.src = `${APP_URL}${PICTURE}?asked=${Date.now()}`;
  };
  const asking = setInterval(ask, ASK_EVERY_MS);
  const end = setTimeout(() => {
    clearInterval(asking);
    onSilent();
  }, ASK_FOR_MS);
  ask();
  return stop;
}
