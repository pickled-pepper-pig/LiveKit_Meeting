# Debug Session: silent-mic-recording

- **Session ID**: `silent-mic-recording`
- **状态**: [OPEN]
- **现象**: 创建会议时偶发 —— 字幕面板显示"麦克风峰值 0%"，录制文件有体积但播放静音；用户实际在正常说话且音量不小。
- **关键共享点**: `nativeAudioTrack` 同一条轨道既发布给 LiveKit（录制来源）又喂给链路A（电平/字幕），轨道静音则两者同时受害。

## 候选假设（可证伪）

1. **H1 - 创建页麦未开（micOnInit=false）**：轨道被 `mute()` 后发布（muted 轨仍发静音帧→录制有体积但静音），链路A 采集 muted 轨→电平 0%。判断点：创建页麦克风开关是否显示"麦克风关闭"；会内"静音"按钮是否显示"已静音"。
2. **H2 - getUserMedia 返回的轨道初始静音（AEC/NS/AGC 处理未就绪 / 设备未激活）**：轨道存在但内容全零，发布与采集同时受害。判断点：会内 `linkA` 采集实际生效设置（`_logTrackSettings`）与 AudioContext state。
3. **H3 - AudioContext 采样率/声道不匹配**：`_createContext` 请求 48000，若设备原生 44100 导致重采样/声道错配产生静音。判断点：`getSettings()` 实际 sampleRate/channelCount 与 context 一致。
4. **H4 - 会内被静音（toggleMute/远程/主持人管控）后链路A 未正确停止或恢复**：静音时电平归零属预期，但用户未感知被静音。判断点：静音按钮状态 + toggleMute 日志。
5. **H5 - 设备选择错误**：getUserMedia 未指定 deviceId，选了"默认"但实际输入是另一个设备。判断点：`track.label` / `deviceId`。

## 证据采集计划

- 在链路A 采集侧插桩上报：轨道 `muted`/`readyState`/`getSettings` 实际值、AudioContext `state`、worklet 首窗 RMS。
- 在入会 effect 上报 `micOnInit`/`aiOnRef`/`muted` 初值。
- 复现时对比日志。

## 进度

- [x] 静态排查（已完成多轮）
- [x] 向用户确认创建页/会内麦克风状态 —— 用户答复：**开麦且未静音** → 排除 H1/H4
- [x] 插桩（audioCaptureLinkA.js 两处：linkA_start_worklet / linkA_first_level，上报 127.0.0.1:7777）
- [ ] 复现（需用户重新创建会议）
- [ ] 分析
- [ ] 修复
- [ ] 验证

## 插桩点
- `audioCaptureLinkA.js` `_startWorklet` 末尾：`linkA_start_worklet`（track muted/readyState/label/deviceId/echoCancellation + ctx state/sampleRate + 请求采样率）
- `_startWorklet` level 回调：`linkA_first_level`（首窗 RMS，判定轨道是否静音/AEC 未就绪）

## 待确认
- 用户复现时用哪台机器访问 18173（127.0.0.1:7777 仅本机可通）
