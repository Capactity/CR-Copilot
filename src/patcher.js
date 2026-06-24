/**
 * 解析 LLM 返回的修复结果 JSON。
 * 处理 LLM 常见的格式问题：markdown 代码块包裹、多余文字等。
 */
export function parseFixResponse(response) {
  if (!response || typeof response !== "string") {
    return { has_fix: false, summary: "AI 返回内容为空", fixed_content: "" };
  }

  // 尝试直接解析
  try {
    return JSON.parse(response.trim());
  } catch {}

  // 提取 ```json ... ``` 或 ``` ... ``` 包裹
  const fencedMatch = response.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fencedMatch) {
    try {
      return JSON.parse(fencedMatch[1].trim());
    } catch {}
  }

  // 提取第一个完整 JSON 对象
  const objectMatch = response.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    try {
      return JSON.parse(objectMatch[0]);
    } catch {}
  }

  return { has_fix: false, summary: "AI 返回格式异常，无法解析", fixed_content: "" };
}
