import { PATHS } from "./paths";

/** The link that shows a run to anyone. */
export const sharedRunUrl = (token: string) => `${window.location.origin}${PATHS.shared}/${token}`;
