/**
 * dsh-conversation-folders — 对话记录（transcript）渲染（纯函数，可独立单测）。
 *
 * 输出 markdown 追加到会话文件夹根目录的 `对话记录.md`：
 *  - 用户消息 / 助手最终文本消息各成一节；
 *  - 每个调研回合（turn）结束时追加"调研 N 结束"章节，并列出本次整理的文件。
 */
export const TRANSCRIPT_NAME = "对话记录.md";

function pad(n) {
  return String(n).padStart(2, "0");
}

/** 本地时间格式化：YYYY-MM-DD HH:mm:ss。 */
export function formatLocalTime(ms) {
  const d = new Date(typeof ms === "number" && Number.isFinite(ms) ? ms : Date.now());
  return (
    d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
    " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds())
  );
}

/** 从内容块中提取可读文本（仅 text 块，跳过 reasoning / tool-call / 附件）。 */
export function textBlocksToMarkdown(blocks) {
  if (!Array.isArray(blocks)) return null;
  const parts = [];
  for (const block of blocks) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
      parts.push(block.text.trimEnd());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * 会话记录文件头（首次创建时写入）。
 *
 * 第四个参数 folder 为会话文件夹的绝对路径：写进文件头后，单看对话记录就能
 * 知道该对话的所有文件放在哪里（v0.6.0 起所有文件平铺在这个文件夹里）。
 * 省略 folder 时保持旧格式（兼容 v0.5.x 的调用方与旧测试）。
 */
export function renderHeader(sessionId, workspacePath, startedAt, folder) {
  const lines = [
    "# 对话记录",
    "",
    "- 会话: `" + (typeof sessionId === "string" ? sessionId : "") + "`",
    "- 工作区: `" + (typeof workspacePath === "string" ? workspacePath : "") + "`"
  ];
  if (typeof folder === "string" && folder.length > 0) {
    lines.push("- 文件夹: `" + folder + "`");
  }
  lines.push("- 开始: " + formatLocalTime(startedAt), "", "---");
  return lines.join("\n") + "\n";
}

/** 用户消息章节。eventData 为 user/message 会话事件的 data 字段。 */
export function renderUserSection(eventData, fallbackTime) {
  const text = textBlocksToMarkdown(eventData?.content);
  if (text === null) return null;
  return "\n## 用户 · " + formatLocalTime(eventData?.time ?? fallbackTime) + "\n\n" + text + "\n";
}

/** 助手消息章节。eventData 为 assistant/message 会话事件的 data 字段。 */
export function renderAssistantSection(eventData, fallbackTime) {
  const message = eventData?.message ?? eventData;
  const text = textBlocksToMarkdown(message?.content);
  if (text === null) return null;
  return "\n## 助手 · " + formatLocalTime(eventData?.time ?? fallbackTime) + "\n\n" + text + "\n";
}

/**
 * 空闲整理章节。moved 形如 [{ category, to }]（分类模式）或 [{ from, to }]（平铺模式）。
 * 在会话长时间无新任务后执行整理时追加，让用户能看到这次整理产出了什么、
 * 文件最终放在哪里；若文件夹刚按对话标题重命名也一并说明。
 *
 * options:
 *  - folder：会话文件夹绝对路径（写入「文件位置」，方便对话里直接找到文件）；
 *  - flat：true 表示平铺模式（所有文件都在文件夹根目录，保留原始文件名）；
 *  - folderName：文件夹刚按对话标题改名时的新名字；
 *  - outputDir / outputCopied：输出目录副本信息。
 */
export function renderOrganizeSection(runNumber, moved, fallbackTime, options = {}) {
  const lines = ["\n---", "## 整理 · " + formatLocalTime(fallbackTime), ""];
  if (typeof options.folder === "string" && options.folder.length > 0) {
    lines.push("文件位置：`" + options.folder + "`", "");
  }
  if (typeof options.folderName === "string" && options.folderName.length > 0) {
    lines.push("文件夹名已按对话标题更新为 `" + options.folderName + "`。", "");
  }
  const movedCount = Array.isArray(moved) ? moved.length : 0;
  if (options.flat === true) {
    lines.push("本对话的所有文件都平铺在上面的文件夹里（保留原始文件名）。");
    if (movedCount > 0) {
      lines.push("", "本次把 " + movedCount + " 个文件收回根目录：");
      for (const item of moved) {
        lines.push("- `" + (typeof item.to === "string" && item.to.length > 0 ? item.to : "") + "`");
      }
    }
  } else if (movedCount > 0) {
    lines.push("本次整理 " + movedCount + " 个文件（调研 " + runNumber + "）：");
    for (const item of moved) {
      lines.push("- `" + item.category + "/" + item.to + "`");
    }
  } else {
    lines.push("本次未发现需要整理的新文件。");
  }
  if (typeof options.outputDir === "string" && options.outputDir.length > 0 && options.outputCopied > 0) {
    lines.push("", "已复制 " + options.outputCopied + " 个生产文件到输出目录：`" + options.outputDir + "`");
  }
  lines.push("");
  return lines.join("\n");
}