// 审计日志的临时路由页(/audit-legacy)
//
// 【将退役】它是运维/合规视角的"谁在什么时候动了哪场会", 与平台的"查阅授权/操作留痕"
// 有重叠。等平台的授权流水页(GrantsPage)把审计口径接上之后, 门户日志中心可以直接链到
// 平台页, 届时删掉本页即可。
//
// 真正的门槛一直在服务端(AUDIT_VIEW_TOKEN, 见 core/api/audit.js), 本路由**不构成**新的
// 暴露面: 入口按钮仍由 JoinPage 里的 SHOW_AUDIT_ENTRY=false 隐藏, 与旧版一致。
// 也就是说 —— 这里能访问到, 和以前直接手打地址能访问到, 是同一件事(旧版是 SPA 内的
// view state, 本来就没有 URL, 但组件与接口一直是可达的)。
//
// 渲染方式与旧版一致: 整屏铺满、不套平台侧栏。
import React from "react";
import { useNavigate } from "react-router-dom";
import BuildStamp from "../core/ui/BuildStamp.jsx";
import { PLATFORM_PATHS } from "../platform/routes.jsx";
import AuditLogView from "./AuditLogView.jsx";

export default function AuditLegacyPage() {
  const navigate = useNavigate();
  return (
    <>
      <AuditLogView onBack={() => navigate(PLATFORM_PATHS.join)} />
      <BuildStamp />
    </>
  );
}
