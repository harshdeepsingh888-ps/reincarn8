import type { ReactNode } from "react";

import { useConnection } from "../connection/ConnectionProvider";
import { WayIn } from "../pages/account/AccessGate";

/** Shows the runs' pages to someone who can read runs, and leads anyone else to where they can. */
export function RequireConnection({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  return connection === null ? <WayIn /> : children;
}
