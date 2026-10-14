// 旧「历史会议」抽屉的临时路由页(/history-legacy)
//
// 【将退役】这套界面(转写列表 + 录音回看)会被平台的「纪要管理库 + 纪要详情」取代:
// 详情页 MeetingHistory 靠的是"按人查场次"的 /api/meetings, 而平台按"纪要"这一实体
// 统一了权限与服务端算好的 vis/contentMasked 口径。等 MinuteDetailPage 把音频回看与
// 逐条转写补齐后, 删掉本页与 routes.jsx 里的 historyLegacy 即可。
//
// 现在为什么要留着: 发版当天就有用户在用它找上周的录音。平台还没接上录音播放,
// 直接砍掉等于弄丢功能 —— 所以先给它一个路由地址, 入口挂在入会页右上角原位置。
//
// 渲染方式与旧版一致: 整屏铺满、不套平台侧栏(它是深色布局, 塞进 .view 会撑坏)。
import React, { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { portalDisplayName } from "../core/portalIdentity.js";
import BuildStamp from "../core/ui/BuildStamp.jsx";
import { PLATFORM_PATHS } from "../platform/routes.jsx";
import MeetingHistory from "./MeetingHistory.jsx";

export default function HistoryLegacyPage() {
  const navigate = useNavigate();
  const { search } = useLocation();

  // 身份取值口径与旧版 App 的 identity state 完全一致(只是不再有"入会后被改写"这一步):
  // 该值决定历史列表按谁过滤, 取错人会看到空列表, 所以顺序不能调整。
  const [identity] = useState(() => {
    try {
      const q = new URLSearchParams(search);
      return q.get("identity") || q.get("name") || portalDisplayName() || localStorage.getItem("lm_identity") || "";
    } catch {
      return "";
    }
  });

  // 旧版这里还挂着"发版后自动刷新"的检查, 但条件是 view==='join' 才 reload ——
  // 历史页从不自动刷新, 因此本页不需要 startUpdateCheck(避免看着看着页面自己没了)。

  return (
    <>
      <MeetingHistory identity={identity} onBack={() => navigate(PLATFORM_PATHS.join)} />
      <BuildStamp />
    </>
  );
}
