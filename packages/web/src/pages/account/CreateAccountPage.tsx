import { useState } from "react";
import { useLocation } from "react-router";

import { AccountError } from "../../api/account";
import { AuthPage } from "../../components/AuthPage";
import { FormProblem, TextField } from "../../components/TextField";
import { useConnection } from "../../connection/ConnectionProvider";
import { LIST_PATH } from "../../lib/list-path";
import { labelName } from "../../lib/label-name";
import { PATHS } from "../../lib/paths";
import { useForm } from "../../lib/use-form";
import { SignedOutOnly } from "./AccessGate";
import { KeyInstead } from "./KeyInstead";

/** The code in what was pasted: the code itself, or the whole link from the log. */
function codeIn(text: string): string {
  return text.slice(text.lastIndexOf("#") + 1).trim();
}

/**
 * The first visit: the owner's account. The link the server prints carries
 * its setup code in the fragment; without one, the form asks for it.
 */
export function CreateAccountPage() {
  const { access, newKey } = useConnection();
  const { hash } = useLocation();
  // A server that has runs already, from before it had accounts, opens on them. One with none starts with its first run.
  const empty = access.state === "signed-in" && access.projects.every(({ lastRunAt }) => lastRunAt === null);
  return (
    <SignedOutOnly setup signedInTo={newKey !== null || empty ? PATHS.start : LIST_PATH}>
      <CreateAccountForm key={hash} linkCode={codeIn(hash)} />
    </SignedOutOnly>
  );
}

function CreateAccountForm({ linkCode }: { linkCode: string }) {
  const { accountApi, enter } = useConnection();
  const [askCode, setAskCode] = useState(linkCode === "");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const form = useForm(["code", "name", "email", "password"], async () => {
    try {
      const user = await accountApi.setup({ code: askCode ? codeIn(code) : linkCode, name, email, password });
      await enter(user, { makeKey: true });
    } catch (error) {
      if (!askCode && isAboutCode(error)) {
        setAskCode(true);
      }
      throw error;
    }
  });

  const owner = labelName(name);
  return (
    <AuthPage
      title="Create your account"
      lead="You’re the first one here, so you’ll own this server. The account is kept on it and nowhere else."
      tape={{
        lines: [`${owner === "" ? "Your" : `${owner}’s`} runs`, "kept on: this server", "seen by: people you invite"],
        print: ["0 steps", "0 tokens"],
      }}
    >
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        {askCode && (
          <TextField
            label="Setup code"
            name="code"
            value={code}
            onChange={setCode}
            autoComplete="off"
            problem={form.fieldProblems.code}
            hint={
              <>
                It shows that this server is yours. The link in the server’s log has it: <code>docker compose logs server</code>
              </>
            }
            first
          />
        )}
        <TextField label="Your name" name="name" value={name} onChange={setName} autoComplete="name" problem={form.fieldProblems.name} first={!askCode} />
        <TextField
          label="Email"
          name="email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
          hint="You sign in with it. This server sends no email."
          problem={form.fieldProblems.email}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          hint="At least 12 characters."
          problem={form.fieldProblems.password}
        />
        <button type="submit" aria-disabled={form.busy} className="key go big sm:self-start">
          {form.busy ? "Creating…" : "Create account"}
        </button>
      </form>
      <KeyInstead />
    </AuthPage>
  );
}

function isAboutCode(error: unknown): boolean {
  return error instanceof AccountError && error.fields.code !== undefined;
}
