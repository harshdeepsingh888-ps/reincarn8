/**
 * Messages to a chat, through an address (an "incoming webhook") that Slack,
 * Discord or a server the operator names gave out.
 *
 * People type the address, and this server sends to it, from inside its own
 * network. So it goes to these services alone, never to where a redirect
 * leads, and nobody is told more of the answer than its status.
 */

export interface Message {
  text: string;
  /** Of a run to look at; null when the server does not know its own address. */
  link: string | null;
}

export type Sent = { ok: true } | { ok: false; problem: string; /** Whether it may work in a minute. */ again: boolean };

export interface Webhooks {
  /** What the address is of, such as "Slack"; null for one that nothing is sent to. */
  serviceOf(address: string): string | null;
  send(address: string, message: Message): Promise<Sent>;
  /** For whoever gave an address that nothing is sent to. */
  expected: string;
}

interface Service {
  name: string;
  begins: string;
  path: RegExp;
  body(message: Message): unknown;
}

const lines = ({ link }: Message, text: string) => (link === null ? text : `${text}\n${link}`);

const SERVICES: readonly Service[] = [
  {
    name: "Slack",
    begins: "https://hooks.slack.com/services/",
    path: /^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+$/,
    // Otherwise an agent could be called <!channel>.
    body: (message) => ({ text: lines(message, message.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")), unfurl_links: false }),
  },
  ...["https://discord.com", "https://discordapp.com"].map((origin) => ({
    name: "Discord",
    begins: `${origin}/api/webhooks/`,
    path: /^\/api\/webhooks\/\d+\/[\w-]+$/,
    body: (message: Message) => ({
      content: lines(message, message.text.replace(/[\\*_~`|<>#[\]]/g, "\\$&")),
      allowed_mentions: { parse: [] },
      // No preview of the link.
      flags: 4,
    }),
  })),
];

const TIMEOUT_MS = 10_000;

function read(address: string): URL | null {
  try {
    const url = new URL(address);
    return url.username === "" && url.password === "" ? url : null;
  } catch {
    return null;
  }
}

/** `origins`: servers of the operator's own that take { "text": … }, as Slack's do. Any path there is fine. */
export function createWebhooks({ origins = [], fetchImpl = fetch }: { origins?: readonly string[]; fetchImpl?: typeof fetch } = {}): Webhooks {
  const find = (address: string): Service | undefined => {
    const url = read(address);
    if (url === null) {
      return undefined;
    }
    if (origins.includes(url.origin)) {
      return { name: url.host, begins: url.origin, path: /./, body: (message) => ({ text: lines(message, message.text) }) };
    }
    return url.search === "" && url.hash === "" ? SERVICES.find(({ begins, path }) => new URL(begins).origin === url.origin && path.test(url.pathname)) : undefined;
  };
  return {
    serviceOf: (address) => find(address)?.name ?? null,

    async send(address, message) {
      const service = find(address);
      if (service === undefined) {
        // It was one when the alert was made: the operator took its server off the list.
        return { ok: false, problem: "This server does not send to that address any more.", again: false };
      }
      let status: number;
      try {
        const response = await fetchImpl(address, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "Reincarn8" },
          body: JSON.stringify(service.body(message)),
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = response.status;
        await response.body?.cancel();
      } catch {
        return { ok: false, problem: `${service.name} could not be reached.`, again: true };
      }
      if (status >= 200 && status < 300) {
        return { ok: true };
      }
      const gone = status === 404 || status === 410 || status === 403 || status === 401;
      return {
        ok: false,
        problem: gone ? `${service.name} no longer takes messages at that address (it answered ${status}).` : `${service.name} answered ${status}.`,
        again: status === 429 || status >= 500,
      };
    },

    expected: ["https://hooks.slack.com/services/", "https://discord.com/api/webhooks/", ...origins].reduce((list, begins, index, all) =>
      index === all.length - 1 ? `${list} or ${begins}` : `${list}, ${begins}`,
    ),
  };
}
