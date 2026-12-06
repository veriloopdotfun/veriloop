import { describe, expect, it } from "vitest";
import {
  createDecisionProvider,
  JevDecisionProvider,
  LocalDecisionProvider,
  OllamaDecisionProvider,
  type ChoiceOption,
} from "../src/decision/index.js";

const SAMPLE_SKILLS: ChoiceOption[] = [
  {
    id: "animate",
    label: "animate",
    description: "Build CSS and spring web animations, easing curves, durations, and motion transitions.",
  },
  {
    id: "fix-layout-shift",
    label: "fix-layout-shift",
    description: "Find and fix Cumulative Layout Shift (CLS) when fonts, images, or buttons jump on load.",
  },
  {
    id: "orca-linear",
    label: "orca-linear",
    description: "Manage Linear tickets, workflow states, and issue comments via Orca CLI.",
  },
];

describe("DecisionProvider (BYODM)", () => {
  it("local BM25 routes clear prompt to matching skill with high confidence", async () => {
    const provider = new LocalDecisionProvider();
    const res = await provider.choice(
      "Help me fix layout shift CLS where buttons jump when images load",
      SAMPLE_SKILLS,
      { threshold: 0.5 },
    );
    expect(res.chosenId).toBe("fix-layout-shift");
    expect(res.confidence).toBeGreaterThanOrEqual(0.5);
    expect(res.provider).toBe("local-bm25");
  });

  it("local BM25 boosts direct skill mentions", async () => {
    const provider = new LocalDecisionProvider();
    const res = await provider.choice("Please use /orca-linear to update my ticket", SAMPLE_SKILLS, {
      threshold: 0.7,
    });
    expect(res.chosenId).toBe("orca-linear");
    expect(res.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("local BM25 stays quiet (chosenId=null) on unrelated prompt", async () => {
    const provider = new LocalDecisionProvider();
    const res = await provider.choice(
      "What is the capital of France?",
      SAMPLE_SKILLS,
      { threshold: 0.55 },
    );
    expect(res.chosenId).toBeNull();
    expect(res.confidence).toBe(0);
  });

  it("local noul detects user corrections and ignores neutral follow-ups", async () => {
    const provider = new LocalDecisionProvider();
    const corr = await provider.noul(
      "No, I already told you never use hardcoded hex colors, always use design tokens instead!",
      "Is the user correcting a mistake or repeating a rule?",
    );
    expect(corr.decision).toBe(true);
    expect(corr.confidence).toBeGreaterThan(0.6);

    const neutral = await provider.noul(
      "Great, now let's move on to the footer section.",
      "Is the user correcting a mistake or repeating a rule?",
    );
    expect(neutral.decision).toBe(false);
  });

  it("local score computes rubric overlap in [0, 1]", async () => {
    const provider = new LocalDecisionProvider();
    const high = await provider.score(
      "Includes doctor check, isolated port allocation, and decisions.tsv evidence",
      "doctor isolated port decisions evidence",
    );
    const low = await provider.score("banana mango papaya", "doctor isolated port decisions evidence");
    expect(high.score).toBeGreaterThan(0.7);
    expect(low.score).toBe(0);
  });

  it("ollama provider parses structured JSON response and falls back to local on HTTP error", async () => {
    const okProvider = new OllamaDecisionProvider({
      model: "qwen2.5:1.5b",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                chosen_id: "animate",
                confidence: 0.91,
                reason: "explicit animation request",
              }),
            },
          }),
          { status: 200 },
        ),
    });
    const okRes = await okProvider.choice("Add a spring animation", SAMPLE_SKILLS, { threshold: 0.6 });
    expect(okRes.chosenId).toBe("animate");
    expect(okRes.confidence).toBe(0.91);
    expect(okRes.provider).toBe("ollama:qwen2.5:1.5b");

    const fallbackProvider = new OllamaDecisionProvider({
      fallbackToLocal: true,
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const fbRes = await fallbackProvider.choice("fix layout shift CLS", SAMPLE_SKILLS, { threshold: 0.4 });
    expect(fbRes.chosenId).toBe("fix-layout-shift");
    expect(fbRes.reason).toContain("fallback");
  });

  it("jev provider supports native TypeSafe /v1/systemone API and OpenRouter chat JSON", async () => {
    const nativeJev = new JevDecisionProvider({
      baseUrl: "https://api.typesafe.ai",
      apiKey: "test-key",
      fetchFn: async (input, init) => {
        expect(String(input)).toBe("https://api.typesafe.ai/v1/systemone");
        const body = JSON.parse(String(init?.body)) as {
          questions: Record<string, { type: string }>;
        };
        if (body.questions.noul) {
          return new Response(
            JSON.stringify({
              model: "jev-1.14.0",
              answers: { noul: { type: "noul", noul: 0.88 } },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            model: "jev-1.14.0",
            answers: {
              choice: {
                type: "choice",
                choice: "fix-layout-shift",
                confidence: 0.94,
                probabilities: {
                  "fix-layout-shift": 0.94,
                  animate: 0.03,
                  "orca-linear": 0.01,
                  __none__: 0.02,
                },
              },
            },
          }),
          { status: 200 },
        );
      },
    });
    const noulRes = await nativeJev.noul("Don't do that again", "Is this a correction?");
    expect(noulRes.decision).toBe(true);
    expect(noulRes.confidence).toBe(0.88);
    expect(noulRes.provider).toBe("jev:jev-1.14.0");

    const choiceRes = await nativeJev.choice("buttons jump on page load", SAMPLE_SKILLS, {
      threshold: 0.6,
    });
    expect(choiceRes.chosenId).toBe("fix-layout-shift");
    expect(choiceRes.confidence).toBe(0.94);

    const openRouterJev = new JevDecisionProvider({
      baseUrl: "https://openrouter.ai/api/v1/chat/completions",
      apiKey: "or-key",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ score: 0.82, reason: "strong match" }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    const scoreRes = await openRouterJev.score("well tested", "code quality");
    expect(scoreRes.score).toBe(0.82);
  });

  it("factory resolves provider from env and defaults to local", () => {
    expect(createDecisionProvider({}, {}).kind).toBe("local");
    expect(createDecisionProvider({}, { VERILOOP_DECISION_PROVIDER: "ollama" }).kind).toBe("ollama");
    expect(createDecisionProvider({}, { VERILOOP_DECISION_PROVIDER: "jev" }).kind).toBe("jev");
  });
});
