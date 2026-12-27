import { patchReturn, type LlmWrapperOptions } from "./llm/common";
import { wrapOpenAI } from "./llm/openai";
import { safeGet } from "./serialize";

/** The part of a LangChain.js ChatOpenAI that wrapChatOpenAI uses. @langchain/openai isn't imported. */
export interface ChatOpenAILike {
  withConfig(config: never): unknown;
}

/** Makes the OpenAI client if there is none yet, sets it as `client`, and returns a call's options. */
const MAKES_CLIENT = "_getClientOptions";

/**
 * Traces the calls of a LangChain.js ChatOpenAI or AzureChatOpenAI: each
 * becomes an "llm" span, as with wrapOpenAI. ChatOpenAI has no option for a
 * client of your own and makes one at its first call, so this wraps that
 * client as it is made, with every setting the model gave it.
 *
 * Patches the model in place and returns it. bindTools, withStructuredOutput
 * and withConfig make a new model from the first one's settings; those are
 * wrapped too. Wrapping the same model twice has no further effect.
 */
export function wrapChatOpenAI<T extends ChatOpenAILike>(model: T, options?: LlmWrapperOptions): T {
  let found = false;
  // ChatOpenAI hands each call to one of these two, which makes its own client. A model built from one
  // of them, such as ChatXAI or ChatDeepSeek, makes its calls itself.
  for (const caller of [model, safeGet(model, "completions"), safeGet(model, "responses")]) {
    if (typeof caller !== "object" || caller === null || typeof safeGet(caller, MAKES_CLIENT) !== "function") {
      continue;
    }
    found = true;
    patchReturn(caller, MAKES_CLIENT, () => {
      const client = safeGet(caller, "client");
      if (typeof client === "object" && client !== null) {
        wrapOpenAI(client as Parameters<typeof wrapOpenAI>[0], options);
      }
    });
  }
  if (!found) {
    throw new TypeError(
      "wrapChatOpenAI: model must be a ChatOpenAI or AzureChatOpenAI from @langchain/openai, not a chain made from one",
    );
  }
  patchReturn(model, "withConfig", (bound) => {
    if (typeof bound === "object" && bound !== null && typeof safeGet(bound, MAKES_CLIENT) === "function") {
      wrapChatOpenAI(bound as ChatOpenAILike, options);
    }
  });
  return model;
}
