// 页面右下角常显的构建版本标记。刻意做成 pointer-events:none, 不挡任何操作。
//
// 为什么从 App.jsx 抽出来: 原来只有一个根组件负责渲染它, 路由化之后 /join、/meeting、
// 旧历史页、旧审计页各自成为独立组件, 但版本号在每个视图都必须常显 —— 项目里排查
// "改完不生效"的第一步就是看这个角标, 少挂一个视图就会让人误判成代码问题。
//
// 版本唯一来源是 frontend/version.json(构建期内联), 不手写、不另立一处。
// 刻意不放 package.json: Dockerfile.app 在装依赖**之前**就 COPY 了 package.json,
// 改它会让 `npm ci` 那层缓存失效、每次发版都要重新联网拉依赖(服务器容器内 npm 常超时失败);
// version.json 落在 `COPY frontend/` 之后, 改它不会带出重装依赖。
// 发版时如何确定下一个版本号, 见 skill: livekit-release。
import React from "react";
import { version as APP_VERSION } from "../../../version.json";

export default function BuildStamp() {
  return <div className="build-stamp" title="当前前端构建版本">v{APP_VERSION}</div>;
}
