// 共享: 优雅关闭 (SIGTERM / SIGINT)
//
// 为什么需要: 各服务原先不处理信号, 进程被 kill 时直接消失 —— 正在收尾的落库请求
// 被截断、DB 连接池不下线(连接悬挂到对端超时)、WS 客户端收不到关闭帧只能等心跳
// 超时。docker stop / systemctl stop / logrotate 都会先发 SIGTERM, 所以这是常规
// 路径而非异常路径。
//
// 语义: 收到信号 => 停止接新连接 => 执行调用方给的收尾步骤 => 退出。
// 收尾有总超时兜底: 卡死步骤不该让进程赖着不死(容器 stop 也会 SIGKILL, 但宿主机
// 上的 nohup 进程没人补刀)。超时后强制退出并返回非零码, 便于脚本/监控识别。
//
// 重复信号(用户连按两次 Ctrl-C)直接强制退出, 不再等收尾。

/**
 * @param {string} name 日志前缀用的服务名
 * @param {() => Promise<void>} close 收尾步骤(自行处理各步失败, 不要抛出)
 * @param {number} [timeoutMs] 收尾总超时, 超时强制 exit(1)
 */
export function installShutdown(name, close, timeoutMs = 8000) {
  let closing = false;

  const handler = async (signal) => {
    if (closing) {
      console.warn(`[${name}] 再次收到 ${signal}, 立即强制退出`);
      process.exit(1);
    }
    closing = true;
    console.log(`[${name}] 收到 ${signal}, 开始优雅关闭(最多 ${timeoutMs}ms)…`);

    const done = (async () => {
      try {
        await close();
      } catch (e) {
        console.error(`[${name}] 收尾步骤异常: ${e?.message ?? e}`);
      }
    })();

    // 超时兜底: 不 ref, 正常收尾时不会阻止进程自然退出
    const timer = setTimeout(() => {
      console.error(`[${name}] 收尾超时(${timeoutMs}ms), 强制退出 —— 可能有连接/请求悬挂`);
      process.exit(1);
    }, timeoutMs);
    timer.unref?.();

    await done;
    clearTimeout(timer);
    console.log(`[${name}] 已优雅退出`);
    process.exit(0);
  };

  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => void handler(sig));
  }
}

/**
 * 收尾小工具: 依次执行若干步骤, 任一步失败/超时都只记日志、不中断后续。
 * 优雅关闭里"某个连接关不掉"不该阻止其它连接被关掉。
 *
 * 每步都有 stepMs 兜底, 因为有些 close() 的回调要等到"最后一个连接结束"才触发:
 * 例如 httpServer.close() 在有 WebSocket 连着时不会回调(升级后的 socket 不计入
 * requestsInFlight)。没有兜底就会卡死在第一步, 后面的关客户端/关连接池全被跳过,
 * 最终只能等总超时强杀 —— 顺序写得再对也没用。
 *
 * @param {Array<[string, () => Promise<void>|void]>} steps
 * @param {number} [stepMs] 单步超时
 */
export async function runSteps(steps, stepMs = 2000) {
  for (const [label, fn] of steps) {
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`超过 ${stepMs}ms`)), stepMs);
        }),
      ]);
    } catch (e) {
      console.warn(`[shutdown] 步骤「${label}」未完成(忽略): ${e?.message ?? e}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
