#!/usr/bin/env node
/**
 * Ask a Claude model through OpenServ's Anthropic-compatible endpoint.
 *
 *   node scripts/ask-claude.mjs "What is 2 + 2?"
 *   node scripts/ask-claude.mjs --model claude-opus-5.5 "Explain this code"
 *   node scripts/ask-claude.mjs --list-models
 *
 * SERV_API_KEY must be set. The default model can be changed with SERV_MODEL.
 */
import Anthropic from "@anthropic-ai/sdk";
import { createInterface } from "node:readline/promises";

const BASE_URL = "https://inference-api.openserv.ai";
const DEFAULT_MODEL = "claude-opus-5.5";
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_SYSTEM = "You are a helpful assistant.";

function usage() {
  console.log(`Usage:
  ask-claude [options] [prompt]

Options:
  -m, --model <id>       Claude model ID (default: $SERV_MODEL or ${DEFAULT_MODEL})
      --max-tokens <n>   Maximum response tokens (default: ${DEFAULT_MAX_TOKENS})
      --system <text>    System prompt (default: ${DEFAULT_SYSTEM})
      --list-models      List the Claude models currently served by OpenServ
  -h, --help             Show this help

If the prompt is omitted, read it from stdin or ask for it interactively.`);
}

function parseArgs(argv) {
  const options = {
    model: process.env.SERV_MODEL || DEFAULT_MODEL,
    maxTokens: Number(process.env.SERV_MAX_TOKENS || DEFAULT_MAX_TOKENS),
    system: process.env.SERV_SYSTEM || DEFAULT_SYSTEM,
    listModels: false,
    help: false,
    prompt: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--model" || argument === "-m") {
      options.model = argv[++index];
    } else if (argument === "--max-tokens") {
      options.maxTokens = Number(argv[++index]);
    } else if (argument === "--system") {
      options.system = argv[++index];
    } else if (argument === "--list-models") {
      options.listModels = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      options.prompt.push(argument);
    }
  }

  if (!options.model) throw new Error("--model needs a model ID");
  if (!Number.isInteger(options.maxTokens) || options.maxTokens < 1) {
    throw new Error("--max-tokens needs a positive integer");
  }
  if (!options.system) throw new Error("--system needs text");

  return options;
}

async function readPrompt(argumentPrompt) {
  if (argumentPrompt) return argumentPrompt;

  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return chunks.join("").trim();
  }

  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await input.question("You: ")).trim();
  } finally {
    input.close();
  }
}

async function listModels(apiKey) {
  const response = await fetch(`${BASE_URL}/v1/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    throw new Error(`OpenServ HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }

  const payload = await response.json();
  const models = (payload.items || []).filter((model) => model.provider === "anthropic");
  if (models.length === 0) {
    console.log("OpenServ returned no Claude models.");
    return;
  }

  console.log("Claude models available through OpenServ:");
  for (const model of models) console.log(`  ${model.modelId}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const apiKey = process.env.SERV_API_KEY;
  if (!apiKey) {
    throw new Error("SERV_API_KEY is not set. Source ~/.config/openserv/env or reload ~/.bashrc.");
  }

  if (options.listModels) {
    await listModels(apiKey);
    return;
  }

  const prompt = await readPrompt(options.prompt.join(" "));
  if (!prompt) throw new Error("Provide a prompt, pipe one through stdin, or answer the prompt.");

  const client = new Anthropic({
    baseURL: BASE_URL,
    authToken: apiKey,
  });

  const message = await client.messages.create({
    model: options.model,
    max_tokens: options.maxTokens,
    system: options.system,
    messages: [{ role: "user", content: prompt }],
  });

  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  console.log(text || JSON.stringify(message.content));
}

main().catch((error) => {
  const status = error?.status ? ` (HTTP ${error.status})` : "";
  console.error(`ask-claude failed${status}: ${error?.message || String(error)}`);
  process.exitCode = 1;
});
