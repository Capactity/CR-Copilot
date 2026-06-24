import express from "express";
import cors from "cors";
import ChatGPT from "./chatgpt.js";
import Gitlab from "./gitlab.js";
import * as dotenv from "dotenv";
import { addTask, updateTask, deleteTask, getTasks } from "./taskManage.js";
import logger from './logger.js';
import { sendMessage } from "./message.js";

const app = express();

// let stopLoop = false;

dotenv.config();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.get("/", async (req, res) => {
  logger.success(new Date().toLocaleString(), req.url, req.method);
  res.send("get-ok");
});

app.post("/code-review", async (req, res) => {
  try {
    const { body, query } = req;
    const chatgpt = new ChatGPT();
    const gitlab = new Gitlab({
      projectId: body.project.id,
      mrIId: body.object_attributes.iid,
      accessToken: query.access_token,
    });
    if(!body.object_attributes.iid) {
      return res.status(200).send({ status: "200", msg: "no changes" });
    }
    const { state, changes, ref, sourceBranch, targetBranch } = await gitlab.getChanges();
    logger.info("changes", changes.length);
    if(changes.length === 0) {
      await deleteTask(body.object_attributes.iid);
      return res.status(200).send({ status: "200", msg: "no changes" });
    }
    if (state !== "opened") {
      logger.info("MR is closed");
      await updateTask(body.project.name, body.object_attributes.iid, "closed");
      await deleteTask(body.object_attributes.iid);
      // stopLoop = true;
      return res.status(200).send({ status: "200", msg: "MR is closed" });
    }
    if (!chatgpt) {
      logger.error("Chat is null");
      return res.status(200).send({ status: "200", msg: "ChatGpt is null" });
    }
    const tasks = await getTasks();
    // 任务是否已经存在，如果存在，则不再创建新任务，不做二次审核
    if (tasks.some(task => task.mergeId === body.object_attributes.iid && task.project === body.project.name)) {
      logger.warn(`⚠️ 任务已存在: ${body.project.name} - ${body.object_attributes.iid}`);
      return res.status(200).send({ status: "200", msg: "Task already exists" });
    } else {
      await addTask(body, state, changes.length);
      for (let i = 0; i <= changes.length; i += 1) {
        const tasksList = await getTasks();
        const task = tasksList.find(task => task.mergeId === body.object_attributes.iid && task.project === body.project.name);
        logger.info(`🔄 任务状态: ${body.project.name} - ${body.object_attributes.iid} - ${task.status}`);
        if (task.status === "closed") {
          logger.info(`🔄 任务已关闭: ${body.project.name} - ${body.object_attributes.iid}`);
          await deleteTask(body.object_attributes.iid);
          break;
        }
        if(i === changes.length) {
          const message = '本次变更涉及的所有代码审查已完成，供参考，谢谢！';
          await sendMessage(body.user.name, `项目${body.project.name}的MR#${body.object_attributes.iid}已完成代码审查，请前往仓库查看。`);
          await gitlab.codeReview({ message, ref, change: changes[i - 1] });
          // stopLoop = true;
        } else {
          const change = changes[i];
          const message = await chatgpt.codeReview(change.diff);

          await gitlab.codeReview({ message, ref, change });
        }
      }

      // ── Auto-Fix 阶段 ──────────────────────────────────────────────────────
      await runAutoFix({ gitlab, chatgpt, changes, ref, sourceBranch, targetBranch, body });
      // ───────────────────────────────────────────────────────────────────────

      res.status(200).send({ status: "200", msg: "ok" });
    }

  } catch (error) {
    res.status(500).send({ status: "500", error });
  }
});
app.use((err, req, res, next) => {
  logger.error("something run err...");
  res.status(500).json({ message: err.message });
});
app.listen(4000, '0.0.0.0',() => {
  logger.info("listening on 4000...");
});

/**
 * Auto-Fix 阶段：
 * 1. 创建修复分支 cr-autofix/mr-{iid}
 * 2. 逐文件让 AI 生成修复后完整内容并提交
 * 3. 创建 Fix MR 并在原 MR 上留言
 */
async function runAutoFix({ gitlab, chatgpt, changes, ref, sourceBranch, targetBranch, body }) {
  const mrIId = body.object_attributes.iid;
  const projectName = body.project.name;
  const userName = body.user.name;
  const fixBranchName = `cr-autofix/mr-${mrIId}`;
  const FILE_SIZE_LIMIT = 50000; // 50KB，超出则跳过

  try {
    const alreadyExists = await gitlab.branchExists(fixBranchName);
    if (alreadyExists) {
      logger.warn(`⚠️  修复分支已存在: ${fixBranchName}，跳过 auto-fix`);
      return;
    }

    if (!sourceBranch) {
      logger.warn(`⚠️  sourceBranch 为空，跳过 auto-fix`);
      return;
    }

    await gitlab.createBranch(fixBranchName, sourceBranch);
    logger.info(`✅ 创建修复分支: ${fixBranchName}`);

    const fixResults = [];
    for (const change of changes) {
      try {
        const fileContent = await gitlab.getFileContent(change.newPath, ref.headSha);
        if (!fileContent) {
          logger.warn(`跳过 ${change.newPath}：文件内容为空`);
          continue;
        }
        if (fileContent.length > FILE_SIZE_LIMIT) {
          logger.warn(`跳过 ${change.newPath}：文件超出 ${FILE_SIZE_LIMIT} 字节限制`);
          continue;
        }

        logger.info(`🔧 正在修复: ${change.newPath}`);
        const fixResult = await chatgpt.codeAutoFix(change.newPath, fileContent, change.diff);

        if (fixResult.has_fix && fixResult.fixed_content) {
          await gitlab.updateFile(
            change.newPath,
            fixResult.fixed_content,
            fixBranchName,
            `[CR-Copilot] fix: ${fixResult.summary || change.newPath}`
          );
          fixResults.push({ path: change.newPath, summary: fixResult.summary || "" });
          logger.info(`✅ 修复并提交: ${change.newPath}`);
        } else {
          logger.info(`ℹ️  ${change.newPath} 无需修复: ${fixResult.summary}`);
        }
      } catch (fileErr) {
        logger.error(`文件 ${change.newPath} 修复失败: ${fileErr.message}`);
      }
    }

    if (fixResults.length > 0) {
      const fixDetail = fixResults.map((r) => `- \`${r.path}\`: ${r.summary}`).join("\n");
      const fixMR = await gitlab
        .createMergeRequest(
          fixBranchName,
          targetBranch,
          `[CR-Copilot] 自动修复 MR#${mrIId} 代码问题`,
          `此 MR 由 CR-Copilot 基于 MR#${mrIId} 的 CR 结果自动生成。\n\n共修复 ${fixResults.length} 个文件：\n${fixDetail}\n\n> ⚠️ 请人工审查后决定是否合并。`
        )
        .catch((e) => {
          logger.error(`创建 Fix MR 失败: ${e.message}`);
          return null;
        });

      const mrLink = fixMR?.data?.web_url || `分支 \`${fixBranchName}\``;
      await gitlab.postMRNote(
        `🤖 **CR-Copilot 自动修复完成**\n\n已基于本次 CR 结果生成修复分支，共修复 **${fixResults.length}** 个文件。\n\n${fixDetail}\n\n👉 Fix MR：${mrLink}\n\n> 请人工审查后决定是否合并。`
      );
      await sendMessage(
        userName,
        `[CR-Copilot] 项目 ${projectName} MR#${mrIId} 自动修复完成，共修复 ${fixResults.length} 个文件，请查看：${fixMR?.data?.web_url || fixBranchName}`
      );
    } else {
      logger.info(`ℹ️  MR#${mrIId} 无可自动修复的文件`);
      await gitlab.postMRNote(
        `🤖 **CR-Copilot 自动修复**\n\nCR 完成，代码无明显可自动修复的问题，无需生成修复分支。`
      );
    }
  } catch (fixError) {
    logger.error(`Auto-Fix 阶段异常: ${fixError.message}`);
    await gitlab
      .postMRNote(`🤖 **CR-Copilot 自动修复**\n\n自动修复过程遇到异常，请查看服务日志。`)
      .catch(() => {});
  }
}
