// 简单的日志工具：统一加上模块前缀，方便在控制台里筛选。
export function createLogger(scope) {
  const prefix = `[建联助手:${scope}]`;
  return {
    debug: (...args) => console.debug(prefix, ...args),
    info: (...args) => console.info(prefix, ...args),
    warn: (...args) => console.warn(prefix, ...args),
    error: (...args) => console.error(prefix, ...args),
  };
}
