import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  CreateElicitationRequest,
  RequestError,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import type { ClientCapabilities } from "@agentclientprotocol/sdk";
import { getSessionMessages, type Options } from "@anthropic-ai/claude-agent-sdk";
import type { AcpClient, ClaudeAcpAgent as ClaudeAcpAgentType } from "../acp-agent.js";
import { ALLOW_BYPASS } from "../permissions/modes.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let capturedOptions: Options | undefined;
let contextUsageResult: (() => Promise<{ rawMaxTokens: number; model?: string }>) | undefined;
/** 每次后台 `getContextUsage` 调用携带的选项，按顺序。 */
let contextUsageCalls: Array<{ detail?: "summary" | "full" } | undefined> = [];
let sessionMessages: Record<string, unknown>[];
let sessionMessagesResult: () => Promise<Record<string, unknown>[]>;
let initModels: Record<string, unknown>[] | undefined;
/** Holds the CLI initialization until the test resolves it. */
let initGate: Promise<void> | undefined;
let initError: Error | undefined;
let setModelImpl: ((model: string) => Promise<void>) | undefined;
let interruptImpl: (() => Promise<undefined>) | undefined;
let closeSpy: ReturnType<typeof vi.fn<() => void>>;
let mcpServerStatusResult: () => Promise<Array<{ name: string; status: string }>>;
let mcpAuthenticateImpl: (serverName: string) => Promise<{
  authUrl?: string;
  requiresUserAction: boolean;
  callbackExpected: boolean;
}>;
vi.mock("@anthropic-ai/claude-agent-sdk", async () => {
  const actual = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>(
    "@anthropic-ai/claude-agent-sdk",
  );
  const { makeMockQuery, DEFAULT_CONTEXT_USAGE } = await import("./helpers.js");
  return {
    ...actual,
    query: (args: { prompt: unknown; options: Options }) => {
      capturedOptions = args.options;
      return makeMockQuery({
        interrupt: () => (interruptImpl ? interruptImpl() : Promise.resolve(undefined)),
        close: () => closeSpy(),
        initializationResult: async () => {
          await initGate;
          if (initError) throw initError;
          return initializationResponse();
        },
        setModel: (model: string) => (setModelImpl ? setModelImpl(model) : Promise.resolve()),
        getContextUsage: (opts?: { detail?: "summary" | "full" }) => {
          contextUsageCalls.push(opts);
          return contextUsageResult ? contextUsageResult() : Promise.resolve(DEFAULT_CONTEXT_USAGE);
        },
        mcpServerStatus: () => mcpServerStatusResult(),
        mcpAuthenticate: (serverName: string) => mcpAuthenticateImpl(serverName),
      });
    },
    getSessionMessages: vi.fn(() => sessionMessagesResult()),
  };
});

function initializationResponse() {
  return {
    models: initModels ?? [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet",
        description: "Fast",
        supportsAutoMode: true,
      },
    ],
  };
}

vi.mock("../tools.js", async () => {
  const actual = await vi.importActual<typeof import("../tools.js")>("../tools.js");
  return {
    ...actual,
    registerHookCallback: vi.fn(),
  };
});

describe("createSession options merging", () => {
  let agent: ClaudeAcpAgentType;
  let ClaudeAcpAgent: typeof ClaudeAcpAgentType;
  let emptyConfigDir: string;

  function createMockClient(): AcpClient {
    return {
      sessionUpdate: async (_notification: SessionNotification) => {},
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      readTextFile: async () => ({ content: "" }),
      writeTextFile: async () => ({}),
    } as unknown as AcpClient;
  }

  beforeEach(async () => {
    capturedOptions = undefined;
    contextUsageResult = undefined;
    contextUsageCalls = [];
    sessionMessages = [];
    sessionMessagesResult = async () => sessionMessages;
    vi.mocked(getSessionMessages).mockClear();
    initModels = undefined;
    initGate = undefined;
    initError = undefined;
    setModelImpl = undefined;
    interruptImpl = undefined;
    closeSpy = vi.fn<() => void>();
    mcpServerStatusResult = async () => [];
    mcpAuthenticateImpl = async () => ({
      requiresUserAction: false,
      callbackExpected: false,
    });

    // CLAUDE_CONFIG_DIR is read once at module import; point it at an empty
    // dir by default so a developer's own ~/.claude/settings.json (which may
    // pin `model`) never leaks into option assertions.
    emptyConfigDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "acp-cfg-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", emptyConfigDir);

    vi.resetModules();
    const acpAgent = await import("../acp-agent.js");
    ClaudeAcpAgent = acpAgent.ClaudeAcpAgent;

    agent = new ClaudeAcpAgent(createMockClient());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("客户端标题所有权", () => {
    it("传入 disableSessionTitles 时关闭 fork 的标题生成", async () => {
      const { sessionId } = await agent.newSession({
        cwd: emptyConfigDir,
        mcpServers: [],
        _meta: { claudeCode: { disableSessionTitles: true } },
      });
      expect((agent.sessions[sessionId]!.titles as any).disabled).toBe(true);
    });

    it("未传时保持上游自动标题", async () => {
      const { sessionId } = await agent.newSession({ cwd: emptyConfigDir, mcpServers: [] });
      expect((agent.sessions[sessionId]!.titles as any).disabled).toBe(false);
    });
  });

  describe("客户端模型目录同步", () => {
    const model = "acme-slow[1m]";

    it("新建与恢复会话把 extraModels 逐字追加到 CLI modelPicker", async () => {
      const params = {
        cwd: emptyConfigDir,
        mcpServers: [],
        _meta: { extraModels: [model, "acme-other[1m]", model] },
      };
      const { sessionId } = await agent.newSession(params);
      const expected = { options: [{ model }, { model: "acme-other[1m]" }] };
      expect(capturedOptions?.settings).toEqual({ modelPicker: expected });
      for (const method of ["loadSession", "resumeSession"] as const) {
        const previousOptions = capturedOptions;
        const resumedModel = `acme-${method}[1m]`;
        await agent[method]({
          ...params,
          sessionId,
          _meta: { extraModels: [model, resumedModel] },
        });
        expect(capturedOptions).not.toBe(previousOptions);
        expect(capturedOptions?.resume).toBe(sessionId);
        expect(capturedOptions?.settings).toEqual({
          modelPicker: { options: [{ model }, { model: resumedModel }] },
        });
      }
    });

    it.each([false, true])("保留调用方目录与其它设置（文件形式=%s）", async (asFile) => {
      const settings = {
        useAutoModeDuringPlan: true,
        availableModels: [model],
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [{ model, label: "自定义标签" }],
        },
      };
      const file = path.join(emptyConfigDir, "caller.json");
      if (asFile) await fs.promises.writeFile(file, JSON.stringify(settings));
      await agent.newSession({
        cwd: emptyConfigDir,
        mcpServers: [],
        _meta: {
          extraModels: [model, "acme-other[1m]"],
          claudeCode: { options: { settings: asFile ? file : settings } },
        },
      });
      expect(capturedOptions?.settings).toEqual({
        ...settings,
        modelPicker: {
          ...settings.modelPicker,
          options: [...settings.modelPicker.options, { model: "acme-other[1m]" }],
        },
      });
      if (asFile) expect(JSON.parse(await fs.promises.readFile(file, "utf8"))).toEqual(settings);
    });

    it("保留用户目录但不把项目目录提升到受信任设置层", async () => {
      await fs.promises.writeFile(
        path.join(emptyConfigDir, "settings.json"),
        JSON.stringify({ modelPicker: { options: [{ model: "acme-user", label: "用户模型" }] } }),
      );
      const cwd = path.join(emptyConfigDir, "workspace");
      await fs.promises.mkdir(path.join(cwd, ".claude"), { recursive: true });
      await fs.promises.writeFile(
        path.join(cwd, ".claude", "settings.json"),
        JSON.stringify({ modelPicker: { options: [{ model: "acme-project" }] } }),
      );
      await agent.newSession({ cwd, mcpServers: [], _meta: { extraModels: [model] } });
      expect(capturedOptions?.settings).toEqual({
        modelPicker: { options: [{ model: "acme-user", label: "用户模型" }, { model }] },
      });
    });

    it("provider 路由覆盖仍保留 CLI 模型目录", async () => {
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gateway.example.com",
        headers: {},
      });
      await agent.newSession({
        cwd: emptyConfigDir,
        mcpServers: [],
        _meta: { extraModels: [model] },
      });
      expect(capturedOptions?.settings).toMatchObject({
        modelPicker: { options: [{ model }] },
        apiKeyHelper: "",
        env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" },
      });
    });

    it("禁用用户设置时不继承用户目录", async () => {
      await fs.promises.writeFile(
        path.join(emptyConfigDir, "settings.json"),
        JSON.stringify({ modelPicker: { options: [{ model: "acme-user" }] } }),
      );
      await agent.newSession({
        cwd: emptyConfigDir,
        mcpServers: [],
        _meta: { extraModels: [model], claudeCode: { options: { settingSources: [] } } },
      });
      expect(capturedOptions?.settings).toEqual({ modelPicker: { options: [{ model }] } });
    });
  });

  for (const method of ["resumeSession", "loadSession"] as const) {
    for (const limit of ["maxTurns", "maxBudgetUsd"] as const) {
      it(`${method} applies added, tightened and removed ${limit} to the SDK query`, async () => {
        const cwd = process.cwd();
        const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });

        for (const value of [10, 1, undefined]) {
          const previousOptions = capturedOptions;
          await agent[method]({
            sessionId,
            cwd,
            mcpServers: [],
            _meta: { claudeCode: { options: { [limit]: value } } },
          });

          expect(capturedOptions).not.toBe(previousOptions);
          expect(capturedOptions?.[limit]).toBe(value);
          expect(capturedOptions?.resume).toBe(sessionId);
        }
      });
    }

    it(`${method} reuses the SDK query when execution limits are unchanged`, async () => {
      const cwd = process.cwd();
      const { sessionId } = await agent.newSession({
        cwd,
        mcpServers: [],
        _meta: { claudeCode: { options: { maxTurns: 10, maxBudgetUsd: 1 } } },
      });
      const previousOptions = capturedOptions;

      await agent[method]({
        sessionId,
        cwd,
        mcpServers: [],
        _meta: { claudeCode: { options: { maxBudgetUsd: 1, maxTurns: 10 } } },
      });

      expect(capturedOptions).toBe(previousOptions);
    });
  }

  describe("allowDangerouslySkipPermissions", () => {
    it("requests bypass capability by default and mirrors it in the mode catalog", async () => {
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.allowDangerouslySkipPermissions).toBe(ALLOW_BYPASS);
      expect(response.modes!.availableModes.some((mode) => mode.id === "bypassPermissions")).toBe(
        ALLOW_BYPASS,
      );
    });
  });

  it("forwards user-provided disallowedTools without re-adding AskUserQuestion", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            disallowedTools: ["WebSearch", "WebFetch"],
          },
        },
      },
    });

    // User-provided tools should be present
    expect(capturedOptions!.disallowedTools).toContain("WebSearch");
    expect(capturedOptions!.disallowedTools).toContain("WebFetch");
    // AskUserQuestion is now supported over ACP — no longer force-disabled
    expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
  });

  it("leaves disallowedTools empty when user provides none", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });

    expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
    expect(capturedOptions!.disallowedTools).toEqual([]);
  });

  it("ignores the provider-specific main-thread agent option", async () => {
    const response = await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: { agent: "reviewer" },
        },
      },
    });

    expect(capturedOptions).not.toHaveProperty("agent");
    expect(response.configOptions?.some((option) => option.id === "agent")).toBe(false);
  });

  it("works when user provides empty disallowedTools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            disallowedTools: [],
          },
        },
      },
    });

    expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
  });

  it("still honors a user request to disable AskUserQuestion", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            disallowedTools: ["AskUserQuestion"],
          },
        },
      },
    });

    expect(capturedOptions!.disallowedTools).toContain("AskUserQuestion");
  });

  it("sets tools to empty array when disableBuiltInTools is true", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        claudeCode: {
          options: {
            disallowedTools: ["CustomTool"],
          },
        },
      },
    });

    // disableBuiltInTools removes all built-in tools from context
    expect(capturedOptions!.tools).toEqual([]);
    // User-provided disallowedTools still apply
    expect(capturedOptions!.disallowedTools).toContain("CustomTool");
    expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
  });

  it("merges user-provided hooks with ACP hooks", async () => {
    const userPreToolUseHook = { hooks: [{ command: "echo pre" }] };

    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            hooks: {
              PreToolUse: [userPreToolUseHook],
              PostToolUse: [{ hooks: [{ command: "echo user-post" }] }],
            },
          },
        },
      },
    });

    // User's PreToolUse hooks are preserved
    expect(capturedOptions!.hooks?.PreToolUse).toHaveLength(1);
    expect(capturedOptions!.hooks?.PreToolUse?.[0]).toEqual(userPreToolUseHook);
    // PostToolUse should contain both user and ACP hooks
    expect(capturedOptions!.hooks?.PostToolUse).toHaveLength(2);
  });

  it("injects CLAUDE_CODE_SUBAGENT_MODEL pinned to the session model", async () => {
    vi.stubEnv("ANTHROPIC_MODEL", "kimi-k3[1m]");
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("kimi-k3[1m]");
  });

  it("does not override a caller-provided CLAUDE_CODE_SUBAGENT_MODEL", async () => {
    vi.stubEnv("ANTHROPIC_MODEL", "kimi-k3[1m]");
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-4-6",
            },
          },
        },
      },
    });

    expect(capturedOptions!.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-sonnet-4-6");
  });

  it("does not override a host-provided CLAUDE_CODE_SUBAGENT_MODEL", async () => {
    vi.stubEnv("ANTHROPIC_MODEL", "kimi-k3[1m]");
    vi.stubEnv("CLAUDE_CODE_SUBAGENT_MODEL", "claude-sonnet-4-6");
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-sonnet-4-6");
  });

  it("omits CLAUDE_CODE_SUBAGENT_MODEL when no session model can be resolved", async () => {
    vi.stubEnv("ANTHROPIC_MODEL", "");
    // The fork exports this var into the CLI env it spawns (and into dev
    // shells dogfooding it); without stubbing, it would leak in via the
    // `...process.env` spread and look like an injection.
    vi.stubEnv("CLAUDE_CODE_SUBAGENT_MODEL", "");
    const emptyCwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "acp-nomodel-"));
    await agent.newSession({ cwd: emptyCwd, mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBeFalsy();
  });

  it("defaults CLAUDE_CODE_ENTRYPOINT to universe-editor", async () => {
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "");
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_ENTRYPOINT).toBe("universe-editor");
  });

  it("respects a caller-provided CLAUDE_CODE_ENTRYPOINT", async () => {
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "");
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
            },
          },
        },
      },
    });

    expect(capturedOptions!.env?.CLAUDE_CODE_ENTRYPOINT).toBe("sdk-ts");
  });

  it("respects a host-provided CLAUDE_CODE_ENTRYPOINT", async () => {
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_ENTRYPOINT).toBe("sdk-ts");
  });

  it("opts into the task-list tools by default", async () => {
    vi.stubEnv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "");
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("1");
  });

  it("respects a caller-provided CLAUDE_CODE_ENABLE_TODO_TOOLS", async () => {
    vi.stubEnv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "");
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              CLAUDE_CODE_ENABLE_TODO_TOOLS: "0",
            },
          },
        },
      },
    });

    expect(capturedOptions!.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("0");
  });

  it("respects a host-provided CLAUDE_CODE_ENABLE_TODO_TOOLS", async () => {
    vi.stubEnv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "0");
    await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

    expect(capturedOptions!.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("0");
  });

  it("respects a CLAUDE_CODE_ENABLE_TODO_TOOLS the user set in settings.json", async () => {
    vi.stubEnv("CLAUDE_CODE_ENABLE_TODO_TOOLS", "");
    const userSettings = path.join(emptyConfigDir, "settings.json");
    fs.writeFileSync(userSettings, JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: "0" } }));
    try {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBeFalsy();
    } finally {
      fs.rmSync(userSettings, { force: true });
    }
  });

  it("inherits HOME and PATH from process.env when no env is provided", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });

    expect(capturedOptions?.env?.HOME).toBe(process.env.HOME);
    expect(capturedOptions?.env?.PATH).toBe(process.env.PATH);
  });

  it("merges user-provided env vars on top of process.env", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              CUSTOM_VAR: "custom-value",
            },
          },
        },
      },
    });

    expect(capturedOptions?.env?.HOME).toBe(process.env.HOME);
    expect(capturedOptions?.env?.PATH).toBe(process.env.PATH);
    expect(capturedOptions?.env?.CUSTOM_VAR).toBe("custom-value");
  });

  it("allows user-provided env vars to override process.env entries", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            env: {
              HOME: "/custom/home",
            },
          },
        },
      },
    });

    expect(capturedOptions?.env?.HOME).toBe("/custom/home");
  });

  it("defaults tools to claude_code preset when not provided", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
    });

    expect(capturedOptions!.tools).toEqual({ type: "preset", preset: "claude_code" });
  });

  it("passes through user-provided tools string array", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            tools: ["Read", "Glob"],
          },
        },
      },
    });

    expect(capturedOptions!.tools).toEqual(["Read", "Glob"]);
  });

  it("explicit tools array takes precedence over disableBuiltInTools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        claudeCode: {
          options: {
            tools: ["Read", "Glob"],
          },
        },
      },
    });

    expect(capturedOptions!.tools).toEqual(["Read", "Glob"]);
  });

  it("passes through empty tools array to disable all built-in tools", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            tools: [],
          },
        },
      },
    });

    expect(capturedOptions!.tools).toEqual([]);
  });

  it("recreates a resumed Query with changed skills and the same session ID", async () => {
    const created = await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: { skills: ["pdf"] },
        },
      },
    });
    const initialQuery = agent.sessions[created.sessionId]!.query;
    expect(capturedOptions!.skills).toEqual(["pdf"]);

    await agent.resumeSession({
      sessionId: created.sessionId,
      cwd: process.cwd(),
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: { skills: ["docx"] },
        },
      },
    });

    expect(Object.keys(agent.sessions)).toEqual([created.sessionId]);
    expect(agent.sessions[created.sessionId]!.query).not.toBe(initialQuery);
    expect(capturedOptions!.resume).toBe(created.sessionId);
    expect(capturedOptions!.skills).toEqual(["docx"]);
  });

  describe("subagent transcript forwarding", () => {
    it("keeps the legacy default when neither the client nor caller opts in", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.forwardSubagentText).toBe(false);
    });

    it("preserves caller-provided legacy transcript forwarding", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { forwardSubagentText: true } } },
      });

      expect(capturedOptions!.forwardSubagentText).toBe(true);
    });

    it("accepts the legacy transcript extension", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { _meta: { "subagent-transcript": true } },
      });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { forwardSubagentText: false } } },
      });

      expect(capturedOptions!.forwardSubagentText).toBe(true);
    });

    it("enables SDK forwarding after native ACP negotiation", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { subagents: {} } as ClientCapabilities,
      });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { forwardSubagentText: false } } },
      });

      expect(capturedOptions!.forwardSubagentText).toBe(true);
    });
  });

  describe("systemPrompt via _meta", () => {
    it("defaults to the claude_code preset when not provided", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
      });
    });

    it("replaces the preset when a string is provided", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { systemPrompt: "custom prompt" },
      });

      expect(capturedOptions!.systemPrompt).toBe("custom prompt");
    });

    it("forwards append", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { systemPrompt: { append: "extra instructions" } },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "extra instructions",
      });
    });

    it("forwards excludeDynamicSections", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { systemPrompt: { excludeDynamicSections: true } },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        excludeDynamicSections: true,
      });
    });

    it("forwards append and excludeDynamicSections together", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          systemPrompt: {
            append: "extra instructions",
            excludeDynamicSections: true,
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "extra instructions",
        excludeDynamicSections: true,
      });
    });

    it("ignores caller-provided type/preset overrides", async () => {
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          systemPrompt: {
            type: "something-else",
            preset: "other-preset",
            append: "extra",
          },
        },
      });

      expect(capturedOptions!.systemPrompt).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "extra",
      });
    });
  });

  describe("CLAUDE_MODEL_CONFIG", () => {
    let originalModelConfig: string | undefined;

    beforeEach(() => {
      originalModelConfig = process.env.CLAUDE_MODEL_CONFIG;
      delete process.env.CLAUDE_MODEL_CONFIG;
    });

    afterEach(() => {
      if (originalModelConfig !== undefined) {
        process.env.CLAUDE_MODEL_CONFIG = originalModelConfig;
      } else {
        delete process.env.CLAUDE_MODEL_CONFIG;
      }
    });

    it("passes modelOverrides as settings", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
      });

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toEqual({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
      });
    });

    it("passes availableModels as settings", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        availableModels: ["opus", "sonnet"],
      });

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toEqual({
        availableModels: ["opus", "sonnet"],
      });
    });

    it("passes both modelOverrides and availableModels", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });

      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toEqual({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });
    });

    it("does not add settings when env var is not set", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.settings).toBeUndefined();
    });

    it("merges _meta settings on top of env-derived settings", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
        availableModels: ["opus"],
      });

      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: {
            options: {
              settings: {
                model: "claude-sonnet-4-6",
                modelOverrides: { "claude-opus-4-6": "meta-value" },
              },
            },
          },
        },
      });

      // _meta keys win on conflict, the env-derived catalogue still rides along
      expect(capturedOptions!.settings).toEqual({
        model: "claude-sonnet-4-6",
        modelOverrides: { "claude-opus-4-6": "meta-value" },
        availableModels: ["opus"],
      });
    });

    it("keeps the env-derived model catalogue when _meta only adds an unrelated key", async () => {
      process.env.CLAUDE_MODEL_CONFIG = JSON.stringify({
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
      });

      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: { options: { settings: { useAutoModeDuringPlan: true } } },
        },
      });

      expect(capturedOptions!.settings).toEqual({
        useAutoModeDuringPlan: true,
        modelOverrides: { "claude-opus-4-6": "us.anthropic.claude-opus-4-6-v1" },
      });
    });

    it("throws on invalid JSON", async () => {
      process.env.CLAUDE_MODEL_CONFIG = "not-json";

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toThrow();
    });
  });

  it("merges user-provided mcpServers with ACP mcpServers", async () => {
    await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [
        {
          name: "acp-server",
          command: "node",
          args: ["acp-server.js"],
          env: [],
        },
      ],
      _meta: {
        claudeCode: {
          options: {
            mcpServers: {
              "user-server": {
                type: "stdio",
                command: "node",
                args: ["server.js"],
              },
            },
          },
        },
      },
    });

    // User-provided MCP server should be present
    expect(capturedOptions!.mcpServers).toHaveProperty("user-server");
    // ACP-provided MCP server should also be present
    expect(capturedOptions!.mcpServers).toHaveProperty("acp-server");
  });

  describe("thinking config from MAX_THINKING_TOKENS", () => {
    let originalMaxThinking: string | undefined;

    beforeEach(() => {
      originalMaxThinking = process.env.MAX_THINKING_TOKENS;
      delete process.env.MAX_THINKING_TOKENS;
    });

    afterEach(() => {
      if (originalMaxThinking !== undefined) {
        process.env.MAX_THINKING_TOKENS = originalMaxThinking;
      } else {
        delete process.env.MAX_THINKING_TOKENS;
      }
    });

    it("leaves thinking unset (SDK default) when env var is absent", async () => {
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toBeUndefined();
      // The deprecated option must not be set either.
      expect(capturedOptions!.maxThinkingTokens).toBeUndefined();
    });

    it("maps 0 to disabled thinking", async () => {
      process.env.MAX_THINKING_TOKENS = "0";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({ type: "disabled" });
    });

    it("maps a positive value to a fixed thinking budget", async () => {
      process.env.MAX_THINKING_TOKENS = "12000";
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toEqual({ type: "enabled", budgetTokens: 12000 });
    });

    it("ignores a non-numeric value", async () => {
      process.env.MAX_THINKING_TOKENS = "lots";
      // The bad value is deliberate — capture the agent's warning instead of
      // letting it hit the console.
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(capturedOptions!.thinking).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("MAX_THINKING_TOKENS"));
    });

    it("lets a user-provided thinking option override the env default", async () => {
      process.env.MAX_THINKING_TOKENS = "12000";
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: {
            options: {
              thinking: { type: "adaptive" },
            },
          },
        },
      });
      expect(capturedOptions!.thinking).toEqual({ type: "adaptive" });
    });
  });

  describe("cwd validation", () => {
    it("rejects a relative cwd with invalidParams", async () => {
      await expect(
        agent.newSession({ cwd: "relative/path", mcpServers: [] }),
      ).rejects.toMatchObject({ code: RequestError.invalidParams().code });
    });

    it("rejects a non-existent cwd with invalidParams", async () => {
      const missing = path.join(os.tmpdir(), "claude-acp-does-not-exist-xyz");
      await expect(agent.newSession({ cwd: missing, mcpServers: [] })).rejects.toMatchObject({
        code: RequestError.invalidParams().code,
      });
    });

    it("rejects a cwd that points at a file with invalidParams", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acp-cwd-is-a-file-"));
      const file = path.join(dir, "not-a-directory.txt");
      fs.writeFileSync(file, "not a directory");
      try {
        await expect(agent.newSession({ cwd: file, mcpServers: [] })).rejects.toMatchObject({
          code: RequestError.invalidParams().code,
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("accepts an existing absolute directory", async () => {
      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).resolves.toBeDefined();
    });
  });

  describe("elicitation", () => {
    it("keeps AskUserQuestion enabled (extMethod fallback) and omits elicitation callbacks without elicitation capability", async () => {
      await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
      expect(capturedOptions!.onElicitation).toBeUndefined();
    });

    it("enables AskUserQuestion and wires the elicitation callback when form is supported", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
      expect(typeof capturedOptions!.onElicitation).toBe("function");
    });

    it("wires callbacks for url-only elicitation and keeps AskUserQuestion enabled", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { url: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
      expect(typeof capturedOptions!.onElicitation).toBe("function");
    });

    it("starts MCP OAuth as an ACP URL elicitation and completes it after reconnect", async () => {
      let statusCall = 0;
      mcpServerStatusResult = async () =>
        statusCall++ === 0
          ? [{ name: "linear", status: "needs-auth" }]
          : [{ name: "linear", status: "connected" }];
      const authenticate = vi.fn(async () => ({
        authUrl: "https://example.com/oauth/authorize",
        requiresUserAction: true,
        callbackExpected: true,
      }));
      mcpAuthenticateImpl = authenticate;
      const createElicitation = vi.fn(async (_request: CreateElicitationRequest) => ({
        action: "accept" as const,
      }));
      const completeElicitation = vi.fn(async () => {});
      Object.assign((agent as unknown as { client: object }).client, {
        createElicitation,
        completeElicitation,
      });

      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { url: {} } },
      });
      const { sessionId } = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [
          { name: "linear", type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
        ],
      });

      await vi.waitFor(() => expect(completeElicitation).toHaveBeenCalledOnce());

      expect(authenticate).toHaveBeenCalledWith("linear");
      expect(createElicitation).toHaveBeenCalledOnce();
      const request = createElicitation.mock.calls[0]![0];
      expect(request.mode).toBe("url");
      if (request.mode !== "url") throw new Error("Expected a URL elicitation");
      expect(request).toMatchObject({
        mode: "url",
        sessionId,
        message: "Authenticate with MCP server linear",
        url: "https://example.com/oauth/authorize",
        elicitationId: expect.stringMatching(/^mcp-oauth-/),
      });
      expect(completeElicitation).toHaveBeenCalledWith({
        elicitationId: request.elicitationId,
      });
    });

    it("still merges user-provided disallowedTools when AskUserQuestion is enabled", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { disallowedTools: ["WebSearch"] } } },
      });

      expect(capturedOptions!.disallowedTools).toContain("WebSearch");
      expect(capturedOptions!.disallowedTools).not.toContain("AskUserQuestion");
    });
  });

  describe("session/close right after session/new", () => {
    it("answers at once and closes the query", async () => {
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      await agent.closeSession({ sessionId });

      expect(closeSpy).toHaveBeenCalledOnce();
      expect((agent as unknown as { sessions: Record<string, unknown> }).sessions[sessionId]).toBe(
        undefined,
      );
    });

    it("does not wait for an interrupt queued behind the background getContextUsage", async () => {
      // SDK control requests are serialized. On a fresh session the background
      // getContextUsage is still in flight, so a real CLI answers an interrupt
      // only after it, which took ~3s and timed out the client's close.
      contextUsageResult = () => new Promise<never>(() => {});
      interruptImpl = () => new Promise<never>(() => {});
      const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      const closed = await Promise.race([
        agent.closeSession({ sessionId }).then(() => "closed"),
        new Promise((resolve) => setTimeout(() => resolve("timed out"), 500)),
      ]);

      expect(closed).toBe("closed");
      expect(closeSpy).toHaveBeenCalledOnce();
    });
  });

  describe("context window seeding", () => {
    function sessionFor(sessionId: string) {
      return (agent as unknown as { sessions: Record<string, any> }).sessions[sessionId];
    }

    it("issues no getContextUsage before the session's first turn", async () => {
      // fork 语义：SDK 控制请求单通道串行，新会话的 getContextUsage 在首个 turn
      // 之前不被 CLI 服务（#886/#880，CLI 2.1.220 实测占通道 5~8s），其后第一个
      // 控制请求（setModel 等）会一起排队——契约测试的 `session/new` +
      // `set_config_option` 两腿正是因此超 10s。升级前的 fork 不在 turn 前发
      // getContextUsage，保持该语义；权威窗口交给首条 result 的 modelUsage。
      initModels = [
        { value: "claude-sonnet-4-6", displayName: "Sonnet", description: "Fast" },
        { value: "claude-opus-4-5", displayName: "Opus", description: "Capable" },
      ];
      const ctxSpy = vi.fn(() => new Promise<never>(() => {}));
      contextUsageResult = ctxSpy;

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await new Promise((resolve) => setImmediate(resolve));

      expect(ctxSpy).not.toHaveBeenCalled();
      expect(sessionFor(response.sessionId).contextWindowSize).toBe(200000);
      expect(sessionFor(response.sessionId).contextWindowAuthoritative).toBe(false);

      // 首个 turn 前的模型切换同理：其 setModel 会排在卡住的请求后面。
      await agent.setSessionConfigOption({
        sessionId: response.sessionId,
        configId: "model",
        value: "claude-opus-4-5",
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(ctxSpy).not.toHaveBeenCalled();
      expect(sessionFor(response.sessionId).models.currentModelId).toBe("claude-opus-4-5");
    });

    it("refines a guessed window from getContextUsage in the background once a turn has started", async () => {
      // 已开 turn 后 CLI 会服务控制请求，刷新恢复廉价——上游的窗口纠正在安全时段保留。
      initModels = [
        { value: "claude-sonnet-4-6", displayName: "Sonnet", description: "Fast" },
        { value: "claude-opus-4-5", displayName: "Opus", description: "Capable" },
      ];
      contextUsageResult = async () => ({ rawMaxTokens: 967000 });

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      sessionFor(response.sessionId).hasStartedTurn = true;

      await agent.setSessionConfigOption({
        sessionId: response.sessionId,
        configId: "model",
        value: "claude-opus-4-5",
      });

      await vi.waitFor(() => expect(sessionFor(response.sessionId).contextWindowSize).toBe(967000));
      expect(sessionFor(response.sessionId).contextWindowAuthoritative).toBe(true);
      // `summary` 明细：默认 `full` 会按分类各发一次 messages/count_tokens，切模型
      // 即触发限流；此处的本地位置只需要 rawMaxTokens。
      expect(contextUsageCalls).toEqual([{ detail: "summary" }]);
    });

    it("asks for the summary context usage only once a turn has started", async () => {
      // 与上游不同：fork 在首个 turn 之前不发 getContextUsage（控制请求单通道
      // 串行，turn 前不被服务），故 summary 明细只出现在已开 turn 的刷新里。
      initModels = [
        { value: "claude-sonnet-4-6", displayName: "Sonnet", description: "Fast" },
        { value: "claude-opus-4-5", displayName: "Opus", description: "Capable" },
      ];
      contextUsageResult = async () => ({ rawMaxTokens: 967000 });

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      await new Promise((resolve) => setImmediate(resolve));
      expect(contextUsageCalls).toEqual([]);

      sessionFor(response.sessionId).hasStartedTurn = true;
      await agent.setSessionConfigOption({
        sessionId: response.sessionId,
        configId: "model",
        value: "claude-opus-4-5",
      });
      await vi.waitFor(() => expect(contextUsageCalls).toEqual([{ detail: "summary" }]));
    });

    it("keeps the guessed window when getContextUsage reports a non-positive size", async () => {
      initModels = [
        { value: "claude-sonnet-4-6", displayName: "Sonnet", description: "Fast" },
        { value: "claude-opus-4-5", displayName: "Opus", description: "Capable" },
      ];
      const ctxSpy = vi.fn(async () => ({ rawMaxTokens: 0 }));
      contextUsageResult = ctxSpy;

      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      sessionFor(response.sessionId).hasStartedTurn = true;
      await agent.setSessionConfigOption({
        sessionId: response.sessionId,
        configId: "model",
        value: "claude-opus-4-5",
      });
      await vi.waitFor(() => expect(ctxSpy).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));

      expect(sessionFor(response.sessionId).contextWindowSize).toBe(200000);
      expect(sessionFor(response.sessionId).contextWindowAuthoritative).toBe(false);
    });

    it("session/load restores the transcript model without waiting for getContextUsage", async () => {
      // getContextUsage is a live CLI control request. On a real, large resumed
      // session it can take tens of seconds before returning, so it must stay
      // off the load critical path. Claude restores from this same last
      // assistant model field, which is available through a local transcript
      // read in milliseconds.
      const ctxSpy = vi.fn(() => new Promise<never>(() => {}));
      contextUsageResult = ctxSpy;
      initModels = [
        {
          value: "default",
          displayName: "Default",
          description: "Default model",
          resolvedModel: "claude-sonnet-4-6",
        },
        {
          value: "haiku",
          displayName: "Haiku",
          description: "Fast",
          resolvedModel: "claude-haiku-4-5",
        },
      ];
      sessionMessages = [
        {
          type: "assistant",
          uuid: "assistant-uuid",
          session_id: "resumed-model-probe",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { model: "claude-haiku-4-5", role: "assistant", content: [] },
        },
      ];

      const response = await agent.loadSession({
        sessionId: "resumed-model-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });

      expect(response.configOptions?.find((option) => option.id === "model")?.currentValue).toBe(
        "haiku",
      );
      // Kicked off in the background, never awaited: it never answers here.
      expect(sessionFor("resumed-model-probe").contextWindowAuthoritative).toBe(false);
      expect(getSessionMessages).toHaveBeenCalledTimes(1);
      expect(getSessionMessages).toHaveBeenCalledWith("resumed-model-probe");
    });
    it("session/load seeds no window from getContextUsage; the background reconciliation corrects it", async () => {
      // Fork semantics (see reconcileResumedSessionModel): session/load issues
      // NO getContextUsage round-trip — on a large transcript the report takes
      // seconds to assemble, which regressed session/load from ~2s to 20s+. The
      // load response seeds from cache/heuristic only; the background
      // reconciliation then reads the report (live model + window) and corrects
      // the session. The report is held open across the load, so a blocking
      // round-trip would hang this test instead of silently passing it.
      let resolveUsage!: (value: { rawMaxTokens: number; model?: string }) => void;
      contextUsageResult = () =>
        new Promise<{ rawMaxTokens: number; model?: string }>((resolve) => {
          resolveUsage = resolve;
        });
      sessionMessages = [
        {
          type: "assistant",
          uuid: "assistant-uuid",
          session_id: "resumed-window-probe",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { model: "claude-sonnet-4-6", role: "assistant", content: [] },
        },
      ];

      await agent.loadSession({
        sessionId: "resumed-window-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });

      const session = sessionFor("resumed-window-probe");
      // The load answered while the report was still pending, so nothing on
      // the critical path awaited it and the seed is not authoritative yet.
      expect(session.contextWindowAuthoritative).toBe(false);

      resolveUsage({ rawMaxTokens: 888_000, model: "claude-sonnet-4-6" });
      // The background reconciliation adopts the report's window, capped by any
      // autoCompactWindow clamp configured in this environment.
      await vi.waitFor(() => expect(session.contextWindowAuthoritative).toBe(true));
      expect(session.contextWindowSize).toBeLessThanOrEqual(888_000);
    });

    it("resume remains best-effort when the transcript hint cannot be read", async () => {
      sessionMessagesResult = async () => {
        throw new Error("unreadable transcript");
      };

      await expect(
        agent.resumeSession({
          sessionId: "unreadable-resume-probe",
          cwd: process.cwd(),
          mcpServers: [],
        }),
      ).resolves.toMatchObject({ sessionId: "unreadable-resume-probe" });
    });

    it("restores the transcript model for direct session/new resume metadata", async () => {
      initModels = [
        {
          value: "default",
          displayName: "Default",
          description: "Default model",
          resolvedModel: "claude-sonnet-4-6",
        },
        {
          value: "haiku",
          displayName: "Haiku",
          description: "Fast",
          resolvedModel: "claude-haiku-4-5",
        },
      ];
      sessionMessages = [
        {
          type: "assistant",
          uuid: "assistant-uuid",
          session_id: "direct-resume-probe",
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { model: "claude-haiku-4-5", role: "assistant", content: [] },
        },
      ];

      const response = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: { claudeCode: { options: { resume: "direct-resume-probe" } } },
      });

      expect(response.sessionId).toBe("direct-resume-probe");
      expect(response.configOptions?.find((option) => option.id === "model")?.currentValue).toBe(
        "haiku",
      );
      expect(getSessionMessages).toHaveBeenCalledOnce();
      expect(getSessionMessages).toHaveBeenCalledWith("direct-resume-probe");
    });

    it("scopes providerCacheKey by per-session env routing", async () => {
      // The context-window cache key must distinguish backends exactly as the
      // CLI will see them: a session routed to a proxy via _meta env shares a
      // model id spelling with default-routed sessions but not a context lane,
      // so it must land in its own cache bucket (and two default-routed
      // sessions must share one).
      const r1 = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const r2 = await agent.newSession({
        cwd: process.cwd(),
        mcpServers: [],
        _meta: {
          claudeCode: {
            options: { env: { ANTHROPIC_BASE_URL: "https://window-probe-proxy.example" } },
          },
        },
      });
      const r3 = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(sessionFor(r2.sessionId).providerCacheKey).not.toBe(
        sessionFor(r1.sessionId).providerCacheKey,
      );
      expect(sessionFor(r3.sessionId).providerCacheKey).toBe(
        sessionFor(r1.sessionId).providerCacheKey,
      );
    });

    it("scopes providerCacheKey by provider headers: same endpoint, different headers → different buckets", async () => {
      // Two providers/set configs sharing apiType+baseUrl but differing in
      // headers (e.g. an `anthropic-beta: context-1m-…` routing header) can
      // serve different context lanes for the same model id, so they must not
      // share a window-cache bucket.
      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gw.example",
        headers: {},
      });
      const plain = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const plainProviderCacheKey = sessionFor(plain.sessionId).providerCacheKey;

      await agent.unstable_setProvider({
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://gw.example",
        headers: { "anthropic-beta": "context-1m-2025-08-07" },
      });
      const beta = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(sessionFor(beta.sessionId).providerCacheKey).not.toBe(plainProviderCacheKey);
    });
  });

  describe("refusal fallback dialog", () => {
    it("declares the dialog kind and callback when the client supports form elicitation", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect(capturedOptions!.supportedDialogKinds).toEqual(["refusal_fallback_prompt"]);
      expect(typeof capturedOptions!.onUserDialog).toBe("function");
    });

    it("omits the dialog wiring without form elicitation support (url-only included)", async () => {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { url: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      // The CLI fails closed on the undeclared kind, so the flow degrades to
      // the classic refusal error instead of parking a dialog we can't render.
      expect(capturedOptions!.supportedDialogKinds).toBeUndefined();
      expect(capturedOptions!.onUserDialog).toBeUndefined();
    });

    /** Wire the session up with form support and return the captured dialog
     *  callback plus a mock the test can point the elicitation response at. */
    async function setupDialog() {
      await agent.initialize({
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
      await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const createElicitation = vi.fn();
      (agent as unknown as { client: { createElicitation: unknown } }).client.createElicitation =
        createElicitation;
      return { onUserDialog: capturedOptions!.onUserDialog!, createElicitation };
    }

    const signal = () => ({ signal: new AbortController().signal, requestId: "1" });

    it("renders the prompt as a form elicitation and maps the retry choice", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      createElicitation.mockResolvedValue({
        action: "accept",
        content: { choice: "retry_fallback" },
      });

      const result = await onUserDialog(
        {
          dialogKind: "refusal_fallback_prompt",
          payload: {
            originalModel: "claude-fable-5",
            fallbackModel: "claude-opus-4-8",
            apiRefusalCategory: "cyber",
          },
        },
        signal(),
      );

      expect(result).toEqual({ behavior: "completed", result: "retry_fallback" });
      const request = createElicitation.mock.calls[0][0];
      expect(request.mode).toBe("form");
      expect(request.message).toContain("claude-fable-5");
      expect(request.message).toContain("claude-opus-4-8");
    });

    it("completes with cancelled when the user keeps the refusal", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      createElicitation.mockResolvedValue({ action: "cancel" });

      const result = await onUserDialog(
        {
          dialogKind: "refusal_fallback_prompt",
          payload: { originalModel: "a", fallbackModel: "b" },
        },
        signal(),
      );

      expect(result).toEqual({ behavior: "completed", result: "cancelled" });
    });

    it("cancels unrecognized dialog kinds without presenting anything", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();

      const result = await onUserDialog(
        { dialogKind: "some_future_dialog", payload: {} },
        signal(),
      );

      expect(result).toEqual({ behavior: "cancelled" });
      expect(createElicitation).not.toHaveBeenCalled();
    });

    it("cancels on a malformed payload without presenting anything", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      // The malformed payload is deliberate — capture the agent's warning
      // instead of letting it hit the console.
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };

      const result = await onUserDialog(
        { dialogKind: "refusal_fallback_prompt", payload: { fallbackModel: 42 } },
        signal(),
      );

      expect(result).toEqual({ behavior: "cancelled" });
      expect(createElicitation).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("unexpected shape"));
    });

    it("cancels when the elicitation request fails", async () => {
      const { onUserDialog, createElicitation } = await setupDialog();
      createElicitation.mockRejectedValue(new Error("client exploded"));
      // The client failure is deliberate — capture the agent's warning
      // instead of letting it hit the console.
      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };

      const result = await onUserDialog(
        {
          dialogKind: "refusal_fallback_prompt",
          payload: { originalModel: "a", fallbackModel: "b" },
        },
        signal(),
      );

      expect(result).toEqual({ behavior: "cancelled" });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("client exploded"));
    });
  });

  describe("model switches and PreModelSwitch hooks", () => {
    const TWO_MODELS = [
      {
        value: "claude-sonnet-4-6",
        displayName: "Claude Sonnet",
        description: "Fast",
        supportsAutoMode: true,
      },
      {
        value: "claude-opus-4-8",
        displayName: "Claude Opus",
        description: "Capable",
        supportsAutoMode: true,
      },
    ];

    let originalAnthropicModel: string | undefined;
    let originalClaudeConfigDir: string | undefined;
    let configDir: string;
    beforeEach(() => {
      originalAnthropicModel = process.env.ANTHROPIC_MODEL;
      delete process.env.ANTHROPIC_MODEL;
      // These tests assert which model a fresh session lands on with no
      // override in play, so both override tiers above the SDK's default have
      // to be neutralized: ANTHROPIC_MODEL and `model` from the user
      // settings tier. Without the second one, a developer whose own
      // ~/.claude/settings.json pins a model (e.g. "opus[1m]") sees the
      // session start on that model instead of models[0]. resolveSettings
      // reads the user tier from CLAUDE_CONFIG_DIR at call time, so pointing
      // it at an empty directory is enough.
      originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
      configDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acp-model-config-"));
      process.env.CLAUDE_CONFIG_DIR = configDir;
    });
    afterEach(() => {
      if (originalAnthropicModel !== undefined) {
        process.env.ANTHROPIC_MODEL = originalAnthropicModel;
      } else {
        delete process.env.ANTHROPIC_MODEL;
      }
      if (originalClaudeConfigDir !== undefined) {
        process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
      } else {
        delete process.env.CLAUDE_CONFIG_DIR;
      }
      fs.rmSync(configDir, { recursive: true, force: true });
    });

    it("tolerates a PreModelSwitch hook vetoing the fresh-session model pin", async () => {
      // CLI 2.1.251+: a user-configured PreModelSwitch hook can deny (or
      // 'ask', which headless sessions refuse) the pin's setModel. Terminal
      // Claude Code never lets a hook veto its startup model, so the same
      // config must not fail session/new over ACP — the session stays on the
      // SDK's default, and we report that.
      initModels = TWO_MODELS;
      process.env.ANTHROPIC_MODEL = "opus";
      setModelImpl = () =>
        Promise.reject(new Error("Model switch blocked by a PreModelSwitch hook: pinned by IT"));

      const errorSpy = vi.fn();
      (agent as any).logger = { log: () => {}, error: errorSpy };
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });

      expect((agent as any).sessions[response.sessionId].models.currentModelId).toBe(
        "claude-sonnet-4-6",
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("vetoed by a PreModelSwitch hook"),
        expect.anything(),
      );
    });

    it("still fails session/new loudly on a non-hook setModel failure", async () => {
      initModels = TWO_MODELS;
      process.env.ANTHROPIC_MODEL = "opus";
      setModelImpl = () => Promise.reject(new Error("transport exploded"));

      await expect(agent.newSession({ cwd: process.cwd(), mcpServers: [] })).rejects.toThrow(
        "transport exploded",
      );
    });

    it("routes the PostCompact hook's summary into the session's compaction lifecycle", async () => {
      // The retained summary only reaches the SDK stream framed as the
      // model-facing continuation prompt; the hook is the adapter's source for
      // the ACP compaction_update summary.
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionId = response.sessionId;

      const matchers = capturedOptions!.hooks?.PostCompact;
      expect(matchers).toBeDefined();
      const callback = (matchers!.at(-1) as any).hooks[0];
      // The lifecycle belongs to the stream consumer, which the first prompt
      // starts; a compaction can only ever fire while it is running.
      (agent as any).ensureConsumer((agent as any).sessions[sessionId], sessionId);
      const lifecycle = (agent as any).sessions[sessionId].contextCompaction;
      expect(lifecycle).toBeDefined();
      const recordSummary = vi.spyOn(lifecycle, "recordSummary");

      const base = {
        hook_event_name: "PostCompact",
        session_id: sessionId,
        transcript_path: "",
        cwd: process.cwd(),
        trigger: "manual",
      };
      // A subagent's compaction is not the root session's entity.
      await callback(
        { ...base, agent_id: "agent-1", compact_summary: "<summary>child</summary>" },
        undefined,
        { signal: new AbortController().signal },
      );
      expect(recordSummary).not.toHaveBeenCalled();

      const out = await callback(
        { ...base, compact_summary: "<analysis>x</analysis><summary>Retained.</summary>" },
        undefined,
        { signal: new AbortController().signal },
      );
      expect(out).toEqual({ continue: true });
      expect(recordSummary).toHaveBeenCalledWith(
        "<analysis>x</analysis><summary>Retained.</summary>",
      );
    });

    it("syncs adapter model state when a PostModelSwitch hook reports an external switch", async () => {
      // A `/model <name>` command typed as a prompt switches the session's
      // model with no refusal-fallback frame; the registered PostModelSwitch
      // hook is what keeps the ACP picker truthful.
      initModels = TWO_MODELS;
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionId = response.sessionId;

      const matchers = capturedOptions!.hooks?.PostModelSwitch;
      expect(matchers).toBeDefined();
      const callback = (matchers!.at(-1) as any).hooks[0];

      const hookInput = {
        hook_event_name: "PostModelSwitch",
        session_id: sessionId,
        transcript_path: "",
        cwd: process.cwd(),
        from_model: "claude-sonnet-4-6",
        to_model: "claude-opus-4-8",
        requested_model: "opus",
        source: "command",
        context_tokens: 0,
        prompt_cache_warm: false,
        cache_ttl: "5m",
        estimated_cache_write_usd: 0,
        pricing: "catalog",
      };
      const out = await callback(hookInput, undefined, {
        signal: new AbortController().signal,
      });
      expect(out).toEqual({ continue: true });

      // The sync is detached from the hook response (control requests are
      // serialized); wait for it to land.
      await vi.waitFor(() => {
        expect((agent as any).sessions[sessionId].models.currentModelId).toBe("claude-opus-4-8");
      });
    });

    it("ignores PostModelSwitch reports for the adapter's own setModel calls", async () => {
      initModels = TWO_MODELS;
      const response = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionId = response.sessionId;
      const callback = (capturedOptions!.hooks!.PostModelSwitch!.at(-1) as any).hooks[0];

      await callback(
        {
          hook_event_name: "PostModelSwitch",
          session_id: sessionId,
          transcript_path: "",
          cwd: process.cwd(),
          from_model: "claude-sonnet-4-6",
          to_model: "claude-opus-4-8",
          requested_model: "opus",
          source: "sdk",
          context_tokens: 0,
          prompt_cache_warm: false,
          cache_ttl: "5m",
          estimated_cache_write_usd: 0,
          pricing: "catalog",
        },
        undefined,
        { signal: new AbortController().signal },
      );

      // Detached-sync window: give a stray sync the chance to land, then
      // assert nothing moved.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect((agent as any).sessions[sessionId].models.currentModelId).toBe("claude-sonnet-4-6");
    });
  });

  describe("loadSession history replay", () => {
    const userMessage = (uuid: string, text: string) => ({
      type: "user",
      uuid,
      session_id: "replay-probe",
      parent_tool_use_id: null,
      parent_agent_id: null,
      message: { role: "user", content: [{ type: "text", text }] },
    });

    function capturingAgent(updates: SessionNotification[]) {
      return new ClaudeAcpAgent({
        ...createMockClient(),
        sessionUpdate: async (notification: SessionNotification) => {
          updates.push(notification);
        },
      } as AcpClient);
    }

    it("replays the history while the CLI starts", async () => {
      let releaseInit!: () => void;
      initGate = new Promise((resolve) => (releaseInit = resolve));
      sessionMessages = [userMessage("u1", "first"), userMessage("u2", "second")];
      const updates: SessionNotification[] = [];
      const loading = capturingAgent(updates).loadSession({
        sessionId: "replay-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });
      let loaded = false;
      void loading.then(() => (loaded = true));

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(loaded).toBe(false);
      expect(updates.map((update) => update.update.sessionUpdate)).toEqual([
        "user_message_chunk",
        "user_message_chunk",
      ]);

      releaseInit();
      await expect(loading).resolves.toMatchObject({ sessionId: "replay-probe" });
    });

    it("keeps the not-found error when the CLI finds no conversation", async () => {
      initError = new Error("No conversation found with session ID: replay-probe");
      const updates: SessionNotification[] = [];
      const loadAgent = capturingAgent(updates);

      await expect(
        loadAgent.loadSession({ sessionId: "replay-probe", cwd: process.cwd(), mcpServers: [] }),
      ).rejects.toMatchObject({ code: RequestError.resourceNotFound().code });
      expect(updates).toEqual([]);
      expect((loadAgent as any).sessions["replay-probe"]).toBeUndefined();
    });

    it("stops the replay when the CLI start fails", async () => {
      let failInit!: () => void;
      initGate = new Promise((resolve) => (failInit = resolve));
      initError = new Error("No conversation found with session ID: replay-probe");
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => (releaseRead = resolve));
      sessionMessagesResult = async () => {
        await readGate;
        return [userMessage("u1", "first")];
      };
      const updates: SessionNotification[] = [];
      const loading = capturingAgent(updates).loadSession({
        sessionId: "replay-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });
      const failed = expect(loading).rejects.toMatchObject({
        code: RequestError.resourceNotFound().code,
      });

      failInit();
      // The failed start closes its query, and the load then stops the replay.
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      releaseRead();
      await failed;
      expect(updates).toEqual([]);
    });

    it("sends no update after a load that fails while the replay runs", async () => {
      let failInit!: () => void;
      initGate = new Promise((resolve) => (failInit = resolve));
      initError = new Error("Claude Code process exited with code 1");
      sessionMessages = [
        userMessage("u1", "first"),
        userMessage("u2", "second"),
        userMessage("u3", "third"),
      ];
      const updates: SessionNotification[] = [];
      let releaseClient!: () => void;
      const clientGate = new Promise<void>((resolve) => (releaseClient = resolve));
      const loading = new ClaudeAcpAgent({
        ...createMockClient(),
        sessionUpdate: async (notification: SessionNotification) => {
          updates.push(notification);
          await clientGate;
        },
      } as AcpClient).loadSession({
        sessionId: "replay-probe",
        cwd: process.cwd(),
        mcpServers: [],
      });
      let updatesAtError: number | undefined;
      const failed = loading.then(
        () => expect.unreachable("the load must fail"),
        () => (updatesAtError = updates.length),
      );

      // The client still handles the first replayed update when the CLI start fails.
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      failInit();
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      releaseClient();
      await failed;
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

      expect(updatesAtError).toBeGreaterThan(0);
      expect(updates).toHaveLength(updatesAtError!);
    });

    it("rejects an invalid cwd before it sends an update", async () => {
      sessionMessages = [userMessage("u1", "first")];
      const updates: SessionNotification[] = [];

      await expect(
        capturingAgent(updates).loadSession({
          sessionId: "replay-probe",
          cwd: path.join(os.tmpdir(), "no-such-directory-for-replay-probe"),
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: RequestError.invalidParams().code });
      expect(updates).toEqual([]);
      expect(getSessionMessages).not.toHaveBeenCalled();
    });
  });
});
