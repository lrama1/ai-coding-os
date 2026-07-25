import { strict as assert } from "assert";
import {
  buildMaxTokensParams,
  buildTemperatureParams,
  clampMaxOutputTokens,
  getModelContract,
  usesResponsesApiForTools,
} from "../src/llm/modelContracts";

describe("usesResponsesApiForTools", () => {
  // Regression: sending function tools to a reasoning model on
  // /v1/chat/completions fails with
  // "Function tools with reasoning_effort are not supported".
  it("routes OpenAI reasoning models to the Responses API", () => {
    assert.equal(usesResponsesApiForTools("openai", "gpt-5.6-terra"), true);
    assert.equal(usesResponsesApiForTools("openai", "gpt-5.6-sol"), true);
    assert.equal(usesResponsesApiForTools("openai", "o1-preview"), true);
    assert.equal(usesResponsesApiForTools("openai", "o3-mini"), true);
  });

  it("keeps standard OpenAI chat models on chat completions", () => {
    assert.equal(usesResponsesApiForTools("openai", "gpt-4o"), false);
    assert.equal(usesResponsesApiForTools("openai", "gpt-4"), false);
    assert.equal(usesResponsesApiForTools("openai", "gpt-3.5-turbo"), false);
  });

  it("never applies to other providers", () => {
    assert.equal(usesResponsesApiForTools("anthropic", "claude-3-5-sonnet-latest"), false);
    assert.equal(usesResponsesApiForTools("openrouter", "openai/gpt-5.6-terra"), false);
    assert.equal(usesResponsesApiForTools("copilot", "gpt-5.6-terra"), false);
  });
});

describe("model contracts", () => {
  it("uses max_completion_tokens and no temperature for reasoning models", () => {
    assert.deepEqual(buildMaxTokensParams("openai", "gpt-5.6-terra", 200000), {
      max_completion_tokens: 128000,
    });
    assert.deepEqual(buildTemperatureParams("openai", "gpt-5.6-terra", 0.2), {});
  });

  it("uses max_tokens and temperature for standard chat models", () => {
    assert.deepEqual(buildMaxTokensParams("openai", "gpt-4o", 99999), { max_tokens: 16384 });
    assert.deepEqual(buildTemperatureParams("openai", "gpt-4o", 0.2), { temperature: 0.2 });
  });

  it("clamps the Responses API output limit to the model's ceiling", () => {
    assert.equal(clampMaxOutputTokens("openai", "gpt-5.6-terra", 999999), 128000);
    assert.equal(clampMaxOutputTokens("openai", "gpt-5.6-terra", 8000), 8000);
  });

  it("normalizes OpenRouter to max_tokens even for reasoning models", () => {
    const contract = getModelContract("openrouter", "openai/gpt-5.6-terra");
    assert.equal(contract.maxTokensParam, "max_tokens");
  });

  it("falls back to the standard contract for unknown models", () => {
    const contract = getModelContract("openai", "some-future-model");
    assert.equal(contract.maxTokensParam, "max_tokens");
    assert.equal(contract.supportsTemperature, true);
  });
});
