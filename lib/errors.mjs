// 统一错误类型：处理函数抛出后由 server.mjs 转成 `{error:{code,message}}` 的 JSON 响应。
// 除了 500 之外的错误都当作“预期内的业务错误”，不打印堆栈，只记一行日志。

export class HttpError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code 稳定的机器可读错误码（如 not_found / invalid_body）
   * @param {string} message 面向人（以及客户端日志）的中文说明
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    // 请求体超限这类错误需要立刻断开连接，避免客户端继续上传
    this.closeConnection = false;
  }
}

// 常见错误的小工具，减少重复构造
export const badRequest = (code, message) => new HttpError(400, code, message);
export const notFound = (code, message) => new HttpError(404, code, message);
export const forbidden = (code, message) => new HttpError(403, code, message);
export const unauthorized = (message = '缺少或错误的访问令牌') => new HttpError(401, 'unauthorized', message);
