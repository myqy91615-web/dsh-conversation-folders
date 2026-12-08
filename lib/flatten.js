/**
 * dsh-conversation-folders — 平铺迁移（把 v0.5.x 的分类子目录收回会话文件夹根目录）。
 *
 * v0.6.0 起默认不再按类别细分：所有文件都放在会话文件夹根目录，文件名保持
 * 用户原样（不再自动改名 `调研<N>_<原名>`），对话记录 / 菜单里给出的路径就是
 * 文件的最终位置。此模块负责把旧版本留下的 `01-表格/…`、`02-图表/…` 等分类
 * 子目录里的文件安全地搬回根目录：
 *   - 根目录已经存在同名文件时：若是同一份数据的硬链接（inode 相同）→ 删除
 *     分类里的多余副本；否则保留根目录文件，分类副本改名为 `原名 (2).ext`；
 *   - 搬运后清空的分类子目录会被删除；
 *   - 整个过程幂等，可重复执行。
 */
import { copyFile, readdir, rename, rmdir, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join } from "node:path";

/** 正则转义（用于把 runNamePrefix 拼进正则）。 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 去掉自动命名前缀，还原用户原始文件名；不是自动命名的名字原样返回。
 * 例：调研1_行业对比.xlsx -> 行业对比.xlsx
 */
export function originalNameFor(fileName, runNamePrefix = "调研") {
  const name = typeof fileName === "string" ? fileName : "";
  const prefix = typeof runNamePrefix === "string" && runNamePrefix.length > 0 ? runNamePrefix : "调研";
  const match = new RegExp("^" + escapeRegExp(prefix) + "\\d+_(.+)$", "u").exec(name);
  return match === null ? name : match[1];
}

/**
 * 生成根目录下不冲突的目标路径：原名被占用时依次尝试 `原名 (2).ext`、`原名 (3).ext`…
 */
export function uniqueTargetName(folder, originalName, exists = existsSync) {
  if (!exists(join(folder, originalName))) return originalName;
  const ext = extname(originalName);
  const stem = ext.length > 0 ? originalName.slice(0, -ext.length) : originalName;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = stem + " (" + index + ")" + ext;
    if (!exists(join(folder, candidate))) return candidate;
  }
  return stem + " (" + Date.now() + ")" + ext;
}

/** 判断两个路径是否指向同一份数据（硬链接 / 同一文件）。 */
async function isSameFile(left, right) {
  try {
    const [a, b] = await Promise.all([stat(left), stat(right)]);
    if (a.size !== b.size) return false;
    if (typeof a.ino === "number" && typeof b.ino === "number" && a.ino !== 0 && b.ino !== 0) {
      return a.ino === b.ino && a.dev === b.dev;
    }
    return false;
  } catch {
    return false;
  }
}

/** 移动文件：rename 优先；跨卷（EXDEV）退复制 + 删除。 */
async function moveFile(source, target) {
  try {
    await rename(source, target);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    await copyFile(source, target);
    await unlink(source);
  }
}

/**
 * 把旧分类子目录里的文件全部收回会话文件夹根目录。
 *
 * @param {string} folder 会话文件夹绝对路径
 * @param {object} options
 * @param {string} [options.runNamePrefix="调研"] 旧自动命名前缀
 * @param {Record<string, string[]>} [options.categoryTable] 旧分类目录表（键为目录名）
 * @returns {Promise<{moved: {from: string, to: string}[], removedArchives: string[], removedDirs: string[]}>}
 *   moved：真正搬回根目录的文件（from 为 `分类/旧名`，to 为根目录最终文件名）；
 *   removedArchives：因根目录已有同名同数据副本而删除的分类副本；
 *   removedDirs：清空后删除的分类子目录名。
 */
export async function flattenFolder(folder, options = {}) {
  const runNamePrefix = typeof options.runNamePrefix === "string" && options.runNamePrefix.length > 0 ? options.runNamePrefix : "调研";
  const categoryTable = options.categoryTable ?? {};
  const categoryNames = Object.keys(categoryTable);
  if (categoryNames.length === 0) return { moved: [], removedArchives: [], removedDirs: [] };

  let rootEntries;
  try {
    rootEntries = await readdir(folder, { withFileTypes: true });
  } catch {
    return { moved: [], removedArchives: [], removedDirs: [] };
  }
  const categoryDirs = rootEntries.filter(
    (item) => item.isDirectory() && !item.isSymbolicLink() && categoryNames.includes(item.name)
  );
  if (categoryDirs.length === 0) return { moved: [], removedArchives: [], removedDirs: [] };

  const moved = [];
  const removedArchives = [];
  const removedDirs = [];

  for (const categoryDir of categoryDirs) {
    const dirPath = join(folder, categoryDir.name);
    let files;
    try {
      files = await readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile()) continue;
      const source = join(dirPath, file.name);
      const originalName = originalNameFor(file.name, runNamePrefix);
      const rootPath = join(folder, originalName);
      if (existsSync(rootPath)) {
        if (await isSameFile(source, rootPath)) {
          try {
            await unlink(source);
            removedArchives.push(categoryDir.name + "/" + file.name);
          } catch {
            // 删除失败就保留，下次再试
          }
          continue;
        }
        const targetName = uniqueTargetName(folder, originalName);
        try {
          await moveFile(source, join(folder, targetName));
          moved.push({ from: categoryDir.name + "/" + file.name, to: targetName });
        } catch {
          // 单个文件失败不阻塞整体迁移
        }
        continue;
      }
      try {
        await moveFile(source, rootPath);
        moved.push({ from: categoryDir.name + "/" + file.name, to: originalName });
      } catch {
        // ignore
      }
    }
    try {
      const left = await readdir(dirPath);
      if (left.length === 0) {
        await rmdir(dirPath);
        removedDirs.push(categoryDir.name);
      }
    } catch {
      // ignore
    }
  }

  return { moved, removedArchives, removedDirs };
}
