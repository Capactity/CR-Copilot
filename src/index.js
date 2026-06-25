import express from "express";
import cors from "cors";
import ChatGPT from "./chatgpt.js";
import Gitlab from "./gitlab.js";
import * as dotenv from "dotenv";
import { addTask, updateTask, deleteTask, getTasks } from "./taskManage.js";
import logger from './logger.js';
import { formatErrorDetail } from "./errorUtils.js";
import { sendMessage } from "./message.js";

const app = express();

// let stopLoop = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isAutoFixBranch = (branchName = "") => branchName.startsWith("cr-autofix/");

async function retryWithLog(task, { attempts, delayMs, shouldRetry, onRetry }) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= attempts || !shouldRetry(err)) {
        throw err;
      }
      await onRetry(err, attempt);
      await sleep(delayMs * attempt);
    }
  }
  throw lastError;
}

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
          await sendMessage(body.user.name, `项目${body.project.name}的MR#${body.object_attributes.iid}已完成代码审查，请前往仓库查看。`).catch(e => logger.warn(`飞书通知跳过: ${e.message}`));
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
 * 1. 逐文件让 AI 生成修复后完整内容
 * 2. 存在真实内容变更时创建修复分支 cr-autofix/mr-{iid} 并提交
 * 3. 创建 Fix MR 并在原 MR 上留言
 */
async function runAutoFix({ gitlab, chatgpt, changes, ref, sourceBranch, targetBranch, body }) {
  const mrIId = body.object_attributes.iid;
  const projectName = body.project.name;
  const userName = body.user.name;
  const fixBranchName = `cr-autofix/mr-${mrIId}`;
  const FILE_SIZE_LIMIT = 50000; // 50KB，超出则跳过
  const AUTO_FIX_RETRY_ATTEMPTS = 3;
  const AUTO_FIX_RETRY_DELAY_MS = 2000;
  const fixBaseRef = ref?.headSha || sourceBranch;
  const expectedBranchSha = ref?.headSha;
  const logAutoFix = (level, message) => {
    const log = logger[level] || logger.info;
    log.call(
      logger,
      `[AutoFix] project=${projectName} mr=${mrIId} branch=${fixBranchName} ${message}`
    );
  };

  try {
    logAutoFix(
      "info",
      `start sourceBranch=${sourceBranch || "-"} targetBranch=${targetBranch || "-"} baseRef=${fixBaseRef || "-"} changes=${changes.length}`
    );

    if (!fixBaseRef) {
      logAutoFix("warn", `skip reason=empty_base_ref`);
      return;
    }

    if (isAutoFixBranch(sourceBranch)) {
      logAutoFix("info", `skip reason=source_branch_is_autofix sourceBranch=${sourceBranch}`);
      return;
    }

    const fixCandidates = [];
    for (const change of changes) {
      try {
        const fileContent = await gitlab.getFileContent(change.newPath, fixBaseRef);
        if (!fileContent) {
          logAutoFix("warn", `skip_file path=${change.newPath} reason=empty_content`);
          continue;
        }
        if (fileContent.length > FILE_SIZE_LIMIT) {
          logAutoFix(
            "warn",
            `skip_file path=${change.newPath} reason=size_limit size=${fileContent.length} limit=${FILE_SIZE_LIMIT}`
          );
          continue;
        }

        logAutoFix("info", `ai_fix_start path=${change.newPath} size=${fileContent.length} attempts=${AUTO_FIX_RETRY_ATTEMPTS}`);
        const fixResult = await retryWithLog(
          (attempt) => {
            logAutoFix("info", `ai_fix_attempt path=${change.newPath} attempt=${attempt}`);
            return chatgpt.codeAutoFix(change.newPath, fileContent, change.diff);
          },
          {
            attempts: AUTO_FIX_RETRY_ATTEMPTS,
            delayMs: AUTO_FIX_RETRY_DELAY_MS,
            shouldRetry: (err) => {
              const status = err.response?.status;
              return !status || status === 408 || status === 429 || status >= 500;
            },
            onRetry: async (err, attempt) => {
              logAutoFix(
                "warn",
                `ai_fix_retry path=${change.newPath} attempt=${attempt} nextAttempt=${attempt + 1} ${formatErrorDetail(err)}`
              );
            },
          }
        );
        const fixedContent = typeof fixResult?.fixed_content === "string" ? fixResult.fixed_content : "";
        logAutoFix(
          "info",
          `ai_fix_result path=${change.newPath} hasFix=${fixResult?.has_fix === true} fixedLength=${fixedContent.length} summary=${fixResult?.summary || "-"}`
        );

        if (fixResult?.has_fix === true && fixedContent) {
          if (fixedContent === fileContent) {
            logAutoFix("info", `skip_file path=${change.newPath} reason=same_content`);
            continue;
          }
          fixCandidates.push({
            path: change.newPath,
            content: fixedContent,
            summary: fixResult.summary || "",
          });
          logAutoFix(
            "info",
            `candidate_added path=${change.newPath} originalLength=${fileContent.length} fixedLength=${fixedContent.length}`
          );
        } else {
          logAutoFix("info", `skip_file path=${change.newPath} reason=no_fix summary=${fixResult?.summary || "-"}`);
        }
      } catch (fileErr) {
        logAutoFix("error", `ai_fix_failed path=${change.newPath} ${formatErrorDetail(fileErr)}`);
      }
    }

    logAutoFix("info", `candidate_summary count=${fixCandidates.length}`);

    if (fixCandidates.length === 0) {
      logAutoFix("info", `finish result=no_candidates action=no_branch_created`);
      await gitlab.postMRNote(
        `🤖 **CR-Copilot 自动修复**\n\nCR 完成，代码无明显可自动修复的问题，无需生成修复分支。`
      );
      return;
    }

    let createdBranch = false;
    const existingBranch = await gitlab.getBranch(fixBranchName);
    if (existingBranch) {
      const branchSha = existingBranch.commit?.id;
      logAutoFix("info", `branch_exists branchSha=${branchSha || "-"} expectedSha=${expectedBranchSha || "-"}`);
      if (expectedBranchSha && branchSha && branchSha !== expectedBranchSha) {
        logAutoFix("warn", `skip reason=branch_base_mismatch branchSha=${branchSha} expectedSha=${expectedBranchSha}`);
        await gitlab.postMRNote(
          `🤖 **CR-Copilot 自动修复**\n\n已生成自动修复候选，但修复分支 \`${fixBranchName}\` 已存在且不是当前 MR HEAD，为避免覆盖已有内容，本次未提交。`
        );
        return;
      }
      logAutoFix("warn", `branch_reuse reason=base_matched_or_unverified`);
    } else {
      await gitlab.createBranch(fixBranchName, fixBaseRef);
      createdBranch = true;
      logAutoFix("info", `branch_created baseRef=${fixBaseRef}`);
    }

    const fixResults = [];
    for (const fixCandidate of fixCandidates) {
      try {
        logAutoFix("info", `commit_start path=${fixCandidate.path} contentLength=${fixCandidate.content.length}`);
        await gitlab.updateFile(
          fixCandidate.path,
          fixCandidate.content,
          fixBranchName,
          `[CR-Copilot] fix: ${fixCandidate.summary || fixCandidate.path}`
        );
        fixResults.push({ path: fixCandidate.path, summary: fixCandidate.summary });
        logAutoFix("info", `commit_success path=${fixCandidate.path}`);
      } catch (fileErr) {
        logAutoFix("error", `commit_failed path=${fixCandidate.path} ${formatErrorDetail(fileErr)}`);
      }
    }

    logAutoFix("info", `commit_summary success=${fixResults.length} candidates=${fixCandidates.length}`);

    if (fixResults.length > 0) {
      const fixDetail = fixResults.map((r) => `- \`${r.path}\`: ${r.summary}`).join("\n");
      logAutoFix("info", `fix_mr_create_start source=${fixBranchName} target=${targetBranch || "-"}`);
      const fixMR = await gitlab
        .createMergeRequest(
          fixBranchName,
          targetBranch,
          `[CR-Copilot] 自动修复 MR#${mrIId} 代码问题`,
          `此 MR 由 CR-Copilot 基于 MR#${mrIId} 的 CR 结果自动生成。\n\n共修复 ${fixResults.length} 个文件：\n${fixDetail}\n\n> ⚠️ 请人工审查后决定是否合并。`
        )
        .catch((e) => {
          logAutoFix("error", `fix_mr_create_failed ${formatErrorDetail(e)}`);
          return null;
        });
      logAutoFix("info", `fix_mr_create_result url=${fixMR?.data?.web_url || "-"} fallbackBranch=${fixBranchName}`);

      const mrLink = fixMR?.data?.web_url || `分支 \`${fixBranchName}\``;
      await gitlab.postMRNote(
        `🤖 **CR-Copilot 自动修复完成**\n\n已基于本次 CR 结果生成修复分支，共修复 **${fixResults.length}** 个文件。\n\n${fixDetail}\n\n👉 Fix MR：${mrLink}\n\n> 请人工审查后决定是否合并。`
      );
      await sendMessage(
        userName,
        `[CR-Copilot] 项目 ${projectName} MR#${mrIId} 自动修复完成，共修复 ${fixResults.length} 个文件，请查看：${fixMR?.data?.web_url || fixBranchName}`
      ).catch(e => logAutoFix("warn", `message_notify_failed ${formatErrorDetail(e)}`));
      logAutoFix("info", `finish result=success fixedFiles=${fixResults.length}`);
    } else {
      if (createdBranch) {
        await gitlab.deleteBranch(fixBranchName).catch((e) => {
          logAutoFix("warn", `empty_branch_cleanup_failed ${formatErrorDetail(e)}`);
        });
        logAutoFix("info", `empty_branch_cleanup_done`);
      }
      logAutoFix("warn", `finish result=no_commit_success candidates=${fixCandidates.length}`);
      await gitlab.postMRNote(
        `🤖 **CR-Copilot 自动修复**\n\n已生成自动修复候选，但提交到修复分支失败，未创建 Fix MR。请查看服务日志。`
      );
    }
  } catch (fixError) {
    logAutoFix("error", `finish result=exception ${formatErrorDetail(fixError)}`);
    await gitlab
      .postMRNote(`🤖 **CR-Copilot 自动修复**\n\n自动修复过程遇到异常，请查看服务日志。`)
      .catch(() => {});
  }
}
