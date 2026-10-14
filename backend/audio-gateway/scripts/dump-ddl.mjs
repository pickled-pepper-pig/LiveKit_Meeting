#!/usr/bin/env node
// 把运行时逐条执行的幂等 DDL(sqlServerStore.js 的 buildDDL)导出成可直接交给
// sqlcmd / SSMS 的脚本, 用途有二:
//   1) DBA 评审「程序会动库里哪些对象」时有一份与代码同步的清单;
//   2) 改 DDL 后先在临时库上跑一遍, 验证语法与幂等(重复执行第二遍必须零报错)。
//
// 用法:
//   node scripts/dump-ddl.mjs                     # 前缀取 DB_TABLE_PREFIX, 默认空
//   node scripts/dump-ddl.mjs --prefix Meet_      # 服务器库(Framework_Silan)口径
//   node scripts/dump-ddl.mjs --prefix Meet_ | sqlcmd -S host,1433 -d Framework_Silan -i /dev/stdin
//
// 与 sql/init.sql 的关系: init.sql 是手写的一份副本(带中文注释, 面向评审), 本脚本是
// 权威来源(代码即事实)。两者不一致时以本脚本为准。
import { buildDDL } from "../src/persistence/sqlServerStore.js";

const arg = (name, dflt = "") => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};

const pfx = arg("prefix", process.env.DB_TABLE_PREFIX || "");
// tedious 不支持 GO, 运行期是逐条 batch 执行; 导出给 sqlcmd 时必须补批处理分隔符,
// 否则 CREATE TABLE ... 后紧跟的 CREATE INDEX 会被当成同一批而在编译期(而非运行期)
// 报"对象不存在"。
const stmts = buildDDL(pfx);
process.stdout.write(
  [`-- 生成自 src/persistence/sqlServerStore.js buildDDL("${pfx}") — 请勿手改`,
   `-- 共 ${stmts.length} 条, 每条一个 batch`,
   ""].join("\n") + stmts.map((s) => `${s.trim()}\nGO\n`).join("\n")
);
