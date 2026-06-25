const MAX_ERROR_DATA_LENGTH = 2000;

const compact = (value) => value.replace(/\s+/g, " ").trim();

const safeStringify = (value) => {
  if (value === undefined) return "";
  if (typeof value === "string") return compact(value);
  try {
    return compact(JSON.stringify(value));
  } catch {
    return compact(String(value));
  }
};

export const formatErrorDetail = (err) => {
  if (!err) return "message=-";

  const parts = [];
  const message = err.message || String(err);
  if (message) parts.push(`message=${message}`);

  const method = err.config?.method?.toUpperCase();
  const baseURL = err.config?.baseURL || "";
  const url = err.config?.url || "";
  if (method || baseURL || url) {
    parts.push(`request=${method || "-"} ${baseURL}${url}`);
  }

  const status = err.response?.status;
  if (status !== undefined) parts.push(`status=${status}`);

  const statusText = err.response?.statusText;
  if (statusText) parts.push(`statusText=${statusText}`);

  const dataText = safeStringify(err.response?.data);
  if (dataText) {
    const trimmed =
      dataText.length > MAX_ERROR_DATA_LENGTH
        ? `${dataText.slice(0, MAX_ERROR_DATA_LENGTH)}...<truncated>`
        : dataText;
    parts.push(`data=${trimmed}`);
  }

  return parts.join(" ");
};
