import { describe, expect, it, vi } from "vitest";
import { messageIdForGrouping } from "../acp-agent.js";
import {
  resolveCompactionForkAnchor,
  resolveForkAnchor,
  resolveRewindAnchor,
  type AnchorChainMessage,
} from "../session-anchor.js";
import type { RawTranscriptEntry } from "../transcript-history.js";

/** 有效链的一条行；assistant 行可选带 API message id（分组锚点）。 */
function row(type: "user" | "assistant", uuid: string, apiId?: string): AnchorChainMessage {
  return apiId === undefined ? { type, uuid, message: {} } : { type, uuid, message: { id: apiId } };
}

/** 原始 transcript 的 queued_command attachment 行。 */
function queuedCommand(uuid: string, parentUuid: string, sourceUuid: string): RawTranscriptEntry {
  return {
    uuid,
    parentUuid,
    type: "attachment",
    attachment: { type: "queued_command", source_uuid: sourceUuid },
  };
}

/** 默认链：user1 → assistant1(api-1) → user2 → assistant2(api-2) → user3。 */
const DEFAULT_CHAIN = [
  row("user", "uuid-user-1"),
  row("assistant", "uuid-asst-1", "api-1"),
  row("user", "uuid-user-2"),
  row("assistant", "uuid-asst-2", "api-2"),
  row("user", "uuid-user-3"),
];

/** turn 中途压缩的原始 transcript：pre-1 → pre-a1 → pre-2 → pre-a2 ‖ boundary → summary → post-a3。
 *  SDK 有效链只剩 summary 起的尾部（{@link COMPACTED_CHAIN}）。 */
const COMPACTED_RAW: RawTranscriptEntry[] = [
  { uuid: "pre-1", parentUuid: null, type: "user", message: {} },
  { uuid: "pre-a1", parentUuid: "pre-1", type: "assistant", message: { id: "api-pre-1" } },
  { uuid: "pre-2", parentUuid: "pre-a1", type: "user", message: {} },
  { uuid: "pre-a2", parentUuid: "pre-2", type: "assistant", message: { id: "api-pre-2" } },
  queuedCommand("pre-att", "pre-a1", "acp-steered-pre"),
  {
    uuid: "boundary",
    parentUuid: null,
    logicalParentUuid: "pre-a2",
    type: "system",
    subtype: "compact_boundary",
  },
  { uuid: "summary", parentUuid: "boundary", type: "user", isCompactSummary: true, message: {} },
  { uuid: "post-a3", parentUuid: "summary", type: "assistant", message: { id: "api-post-3" } },
];
const COMPACTED_CHAIN = [row("user", "summary"), row("assistant", "post-a3", "api-post-3")];

function resolve(options: {
  chain?: AnchorChainMessage[];
  raw?: RawTranscriptEntry[] | undefined;
}) {
  const readChain = vi.fn(async (_dir?: string) => options.chain ?? DEFAULT_CHAIN);
  const readRawEntries = vi.fn(async () => options.raw);
  const anchor = (
    messageId: string,
    extra: { liveUuid?: string; dir?: string } = {},
  ): Promise<{ upToMessageId: string; resolution: string }> =>
    resolveForkAnchor({
      sessionId: "s1",
      messageId,
      liveUuid: extra.liveUuid,
      dir: extra.dir,
      readChain,
      readRawEntries,
      messageIdForGrouping,
    });
  return { anchor, readChain, readRawEntries };
}

describe("resolveForkAnchor", () => {
  it("优先用已取得的 live UUID，且只读一次有效链", async () => {
    const { anchor, readChain, readRawEntries } = resolve({});
    const result = await anchor("anything", { liveUuid: "uuid-user-3" });
    expect(result).toEqual({ upToMessageId: "uuid-asst-2", resolution: "live" });
    expect(readChain).toHaveBeenCalledTimes(1);
    // live 命中时不必回读原始 transcript。
    expect(readRawEntries).not.toHaveBeenCalled();
  });

  it("源会话不驻留时按用户 messageId 在磁盘有效链上解析", async () => {
    const { anchor } = resolve({});
    const result = await anchor("uuid-user-3");
    expect(result).toEqual({ upToMessageId: "uuid-asst-2", resolution: "active" });
  });

  it("assistant 轮次按 API message id 分组匹配", async () => {
    const { anchor } = resolve({});
    const result = await anchor("api-2");
    expect(result).toEqual({ upToMessageId: "uuid-user-2", resolution: "active" });
  });

  it("folded（steering）prompt 回退到 attachment 的 parentUuid", async () => {
    const { anchor } = resolve({
      raw: [queuedCommand("uuid-att-1", "uuid-asst-2", "acp-steered-1")],
    });
    const result = await anchor("acp-steered-1");
    expect(result).toEqual({ upToMessageId: "uuid-asst-2", resolution: "folded" });
  });

  it("folded parent 已不在链上（rewind 丢弃的分支）视为未找到", async () => {
    const { anchor } = resolve({
      raw: [queuedCommand("uuid-att-1", "uuid-rewound-away", "acp-steered-1")],
    });
    await expect(anchor("acp-steered-1")).rejects.toThrow(/not found/i);
  });

  it("压缩前的锚点不在有效链上时沿跨边界的显示链解析", async () => {
    const { anchor } = resolve({ chain: COMPACTED_CHAIN, raw: COMPACTED_RAW });
    await expect(anchor("pre-2")).resolves.toEqual({
      upToMessageId: "pre-a1",
      resolution: "compacted",
    });
  });

  it("live UUID 指向压缩前消息时同样走显示链", async () => {
    const { anchor } = resolve({ chain: COMPACTED_CHAIN, raw: COMPACTED_RAW });
    await expect(anchor("anything", { liveUuid: "pre-2" })).resolves.toEqual({
      upToMessageId: "pre-a1",
      resolution: "compacted",
    });
  });

  it("压缩前的首条消息仍按首条消息报错", async () => {
    const { anchor } = resolve({ chain: COMPACTED_CHAIN, raw: COMPACTED_RAW });
    await expect(anchor("pre-1")).rejects.toThrow(/first message/);
  });

  it("压缩前的 folded prompt 以显示链校验父消息", async () => {
    const { anchor } = resolve({ chain: COMPACTED_CHAIN, raw: COMPACTED_RAW });
    await expect(anchor("acp-steered-pre")).resolves.toEqual({
      upToMessageId: "pre-a1",
      resolution: "folded",
    });
  });

  it("首条消息没有前驱：明确 invalidParams 而不是整份复制", async () => {
    const { anchor, readRawEntries } = resolve({});
    await expect(anchor("uuid-user-1", { liveUuid: "uuid-user-1" })).rejects.toThrow(
      /first message/i,
    );
    // 首条即拒绝，绝不退化成整份复制（不回读 raw、不返回切点）。
    expect(readRawEntries).not.toHaveBeenCalled();
  });

  it("未知锚点：invalidParams", async () => {
    const { anchor } = resolve({});
    await expect(anchor("does-not-exist")).rejects.toThrow(/not found/i);
  });

  it("原始 transcript 读取失败（undefined）时按未找到报错，不整份复制", async () => {
    const { anchor, readRawEntries } = resolve({ raw: undefined });
    await expect(anchor("does-not-exist")).rejects.toThrow(/not found/i);
    expect(readRawEntries).toHaveBeenCalledTimes(1);
  });

  it("非空 cwd 透传给链读取器", async () => {
    const { anchor, readChain } = resolve({});
    await anchor("uuid-user-3", { dir: "/proj" });
    expect(readChain).toHaveBeenCalledWith("/proj");
  });

  it("空 cwd 在 fork 解析中省略（不传 dir）", async () => {
    const { anchor, readChain } = resolve({});
    await anchor("uuid-user-3", { dir: "" });
    expect(readChain).toHaveBeenCalledWith(undefined);
  });
});

function resolveRewind(options: {
  chain?: AnchorChainMessage[];
  raw?: RawTranscriptEntry[] | undefined;
}) {
  const readChain = vi.fn(async (_dir?: string) => options.chain ?? DEFAULT_CHAIN);
  const readRawEntries = vi.fn(async () => options.raw);
  const anchor = (
    messageId: string,
    extra: { dir?: string } = {},
  ): ReturnType<typeof resolveRewindAnchor> =>
    resolveRewindAnchor({
      messageId,
      dir: extra.dir,
      readChain,
      readRawEntries,
      messageIdForGrouping,
    });
  return { anchor, readChain, readRawEntries };
}

describe("resolveRewindAnchor", () => {
  it("把中间 user 轮解析成锚点自身 uuid + 前驱", async () => {
    const { anchor, readRawEntries } = resolveRewind({});
    await expect(anchor("uuid-user-3")).resolves.toEqual({
      anchorUuid: "uuid-user-3",
      previousUuid: "uuid-asst-2",
      resolution: "active",
    });
    // 链命中时不必回读原始 transcript。
    expect(readRawEntries).not.toHaveBeenCalled();
  });

  it("assistant 轮次按 API message id 分组匹配", async () => {
    const { anchor } = resolveRewind({});
    await expect(anchor("api-2")).resolves.toEqual({
      anchorUuid: "uuid-asst-2",
      previousUuid: "uuid-user-2",
      resolution: "active",
    });
  });

  it("首条消息合法：没有前驱，但锚点本身可回退（与 fork 有意不同）", async () => {
    const { anchor } = resolveRewind({});
    await expect(anchor("uuid-user-1")).resolves.toEqual({
      anchorUuid: "uuid-user-1",
      previousUuid: undefined,
      resolution: "active",
    });
  });

  it("压缩前的锚点沿跨边界的显示链解析成自身 uuid + 前驱", async () => {
    const { anchor } = resolveRewind({ chain: COMPACTED_CHAIN, raw: COMPACTED_RAW });
    await expect(anchor("pre-2")).resolves.toEqual({
      anchorUuid: "pre-2",
      previousUuid: "pre-a1",
      resolution: "compacted",
    });
    await expect(anchor("acp-steered-pre")).resolves.toEqual({
      anchorUuid: "pre-att",
      previousUuid: "pre-a1",
      resolution: "folded",
    });
  });

  it("folded（steering）prompt 解析成 attachment 行 uuid + 链上父消息", async () => {
    const { anchor } = resolveRewind({
      raw: [queuedCommand("uuid-att-1", "uuid-asst-2", "acp-steered-1")],
    });
    await expect(anchor("acp-steered-1")).resolves.toEqual({
      anchorUuid: "uuid-att-1",
      previousUuid: "uuid-asst-2",
      resolution: "folded",
    });
  });

  it("folded parent 已不在链上（rewind 丢弃的分支）视为未找到", async () => {
    const { anchor } = resolveRewind({
      raw: [queuedCommand("uuid-att-1", "uuid-rewound-away", "acp-steered-1")],
    });
    await expect(anchor("acp-steered-1")).resolves.toBeUndefined();
  });

  it("未知锚点返回 undefined，由调用方维持既有 invalidParams", async () => {
    const { anchor, readRawEntries } = resolveRewind({});
    await expect(anchor("does-not-exist")).resolves.toBeUndefined();
    expect(readRawEntries).toHaveBeenCalledTimes(1);
  });

  it("原始 transcript 读取失败（undefined）时按未找到处理", async () => {
    const { anchor } = resolveRewind({ raw: undefined });
    await expect(anchor("does-not-exist")).resolves.toBeUndefined();
  });

  it("非空 cwd 透传给链读取器，空 cwd 省略", async () => {
    const { anchor, readChain } = resolveRewind({});
    await anchor("uuid-user-3", { dir: "/proj" });
    expect(readChain).toHaveBeenCalledWith("/proj");
    await anchor("uuid-user-3", { dir: "" });
    expect(readChain).toHaveBeenLastCalledWith(undefined);
  });
});

describe("resolveCompactionForkAnchor", () => {
  function resolveCompaction(raw: RawTranscriptEntry[] | undefined, anchor = "boundary") {
    const readRawEntries = vi.fn(async () => raw);
    return {
      readRawEntries,
      result: resolveCompactionForkAnchor({
        sessionId: "s1",
        anchor,
        readRawEntries,
      }),
    };
  }

  const COMPACTION_RAW: RawTranscriptEntry[] = [
    { uuid: "pre-1", parentUuid: null, type: "user", message: {} },
    {
      uuid: "boundary",
      parentUuid: null,
      logicalParentUuid: "pre-1",
      type: "system",
      subtype: "compact_boundary",
      message: {},
    },
    { uuid: "summary", parentUuid: "boundary", type: "user", isCompactSummary: true, message: {} },
    { uuid: "post-1", parentUuid: "summary", type: "user", message: {} },
  ];

  it("把 compact_boundary 锚点解析到其后的摘要行（inclusive 切片含边界与摘要）", async () => {
    const { result, readRawEntries } = resolveCompaction(COMPACTION_RAW);
    await expect(result).resolves.toEqual({ upToMessageId: "summary", resolution: "summary" });
    expect(readRawEntries).toHaveBeenCalledTimes(1);
  });

  it("边界后没有摘要行时切在边界自身", async () => {
    const raw = COMPACTION_RAW.filter((entry) => entry.isCompactSummary !== true);
    const { result } = resolveCompaction(raw);
    await expect(result).resolves.toEqual({ upToMessageId: "boundary", resolution: "boundary" });
  });

  it("遇到下一个 compact_boundary 即停止查找，不越界取后续摘要", async () => {
    const raw: RawTranscriptEntry[] = [
      ...COMPACTION_RAW.slice(0, 2),
      {
        uuid: "boundary-2",
        parentUuid: null,
        type: "system",
        subtype: "compact_boundary",
        message: {},
      },
      {
        uuid: "summary-2",
        parentUuid: "boundary-2",
        type: "user",
        isCompactSummary: true,
        message: {},
      },
    ];
    const { result } = resolveCompaction(raw);
    await expect(result).resolves.toEqual({ upToMessageId: "boundary", resolution: "boundary" });
  });

  it("只接受 compact_boundary 行作为锚点", async () => {
    const { result } = resolveCompaction(COMPACTION_RAW, "pre-1");
    await expect(result).rejects.toThrow(/not found/i);
  });

  it("锚点缺失或 transcript 读不到时报 invalidParams，绝不回落整份复制", async () => {
    await expect(resolveCompaction(COMPACTION_RAW, "no-such").result).rejects.toThrow(/not found/i);
    await expect(resolveCompaction(undefined).result).rejects.toThrow(/not found/i);
  });
});
