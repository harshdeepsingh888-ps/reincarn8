import { AuthPage } from "../../components/AuthPage";

/** The server could not be asked about a link: it may well still work. */
export function LinkFailed({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <AuthPage
      title="Couldn’t check this link"
      lead={message}
      tape={{
        lines: ["Paused", "the link may", "still work"],
        print: [window.location.host, ""],
      }}
    >
      <div>
        <button type="button" onClick={onRetry} className="key go big">
          Try again
        </button>
      </div>
    </AuthPage>
  );
}
