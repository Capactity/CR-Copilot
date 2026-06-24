import createRequest from "./request.js";
import { config } from "./utils.js";
import { parseFixResponse } from "./patcher.js";

export default class ChatGPT {
  constructor(configMsg) {
    this.language = "Chinese";
  }

  generatePrompt = (patch) => {
    const answerLanguage = `Answer me in ${this.language},`;
    return `下面是gitlab代码代码，请帮我做一个简短的代码审查, 不需要前面的描述，需要严格按照如下回答模版，输出以下两点 1潜在问题限制在100字以内，2 是否存在安全漏洞，3改进建议，用代码给出 ${answerLanguage} 
    ${patch}
    `;
  };

  generateFixPrompt = (filePath, fileContent, diff) => {
    return `你是一个代码修复助手。以下是文件 "${filePath}" 的完整内容和对应的 diff 变更。
请分析 diff 中存在的问题，并给出修复后的完整文件内容。

**diff 变更：**
${diff}

**当前完整文件内容：**
${fileContent}

请严格按照以下 JSON 格式返回，不要输出任何其他内容，不要用 markdown 代码块包裹：
{"has_fix":true,"summary":"简短描述修复了什么问题","fixed_content":"修复后的完整文件内容"}

如果代码没有需要修复的问题，请返回：
{"has_fix":false,"summary":"代码无明显问题，无需修复","fixed_content":""}`;
  };

  sendOpenAI = async (messages) => {
    const API = config.api_config_openai;
    const request = createRequest(API.host, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API.api_key}`,
      },
    });
    return request.post("/v1/chat/completions", {
      model: API.model,
      messages,
      temperature: 0.1,
      max_tokens: 8192,
      stream: false,
    });
  };

  codeReview = async (patch) => {
    if (!patch) {
      return "";
    }
    const prompt = this.generatePrompt(patch);
    const res = await this.sendOpenAI([{ role: "user", content: prompt }]);
    if (res.status === 200) {
      return res.data.choices?.[0]?.message?.content || "暂无建议";
    }
    return "暂无建议";
  };

  codeAutoFix = async (filePath, fileContent, diff) => {
    if (!diff || !fileContent) {
      return { has_fix: false, summary: "", fixed_content: "" };
    }
    const prompt = this.generateFixPrompt(filePath, fileContent, diff);
    const res = await this.sendOpenAI([{ role: "user", content: prompt }]);
    if (res.status === 200) {
      const content = res.data.choices?.[0]?.message?.content || "";
      return parseFixResponse(content);
    }
    return { has_fix: false, summary: "", fixed_content: "" };
  };
}
