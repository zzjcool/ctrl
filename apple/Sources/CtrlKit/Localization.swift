import Foundation

public enum CtrlLanguage: String, CaseIterable, Codable, Equatable, Sendable {
    case zhCN = "zh-CN"
    case enUS = "en-US"

    public static let fallback: CtrlLanguage = .zhCN

    public var code: String { rawValue }

    public init?(code raw: String) {
        let normalized = Self.normalize(raw)
        guard let language = normalized else { return nil }
        self = language
    }

    public static func normalize(_ raw: String?) -> CtrlLanguage? {
        guard let raw else { return nil }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "_", with: "-")
        if value.isEmpty { return nil }
        if value == "zh" || value.hasPrefix("zh-") { return .zhCN }
        if value == "en" || value.hasPrefix("en-") { return .enUS }
        return nil
    }

    public static func resolve(preference: String?, systemLanguages: [String] = []) -> CtrlLanguage {
        let trimmed = preference?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty, trimmed.lowercased() != "auto" {
            if let fixed = normalize(trimmed) {
                return fixed
            }
            return .fallback
        }
        return resolve(systemLanguages: systemLanguages)
    }

    public static func resolve(preference: String?, systemLanguageOrder: [String]) -> CtrlLanguage {
        resolve(preference: preference, systemLanguages: systemLanguageOrder)
    }

    public static func resolve(systemLanguages: [String]) -> CtrlLanguage {
        for raw in systemLanguages {
            if let language = normalize(raw) {
                return language
            }
        }
        return .fallback
    }
}

public enum CtrlStrings {
    public static let catalog: [String: [String: String]] = [
        "nav.sessions": ["zh-CN": "会话", "en-US": "Sessions"],
        "nav.focus": ["zh-CN": "焦点", "en-US": "Focus"],
        "nav.timeline": ["zh-CN": "时间线", "en-US": "Timeline"],
        "nav.settings": ["zh-CN": "设置", "en-US": "Settings"],
        "nav.overview": ["zh-CN": "概览", "en-US": "Overview"],
        "nav.agent": ["zh-CN": "代理", "en-US": "Agent"],
        "auth.title": ["zh-CN": "身份验证", "en-US": "Authentication"],
        "auth.subtitle": ["zh-CN": "连接到受保护的 ctrl 服务", "en-US": "Connect to a protected ctrl server"],
        "auth.serverURL": ["zh-CN": "服务器地址", "en-US": "Server URL"],
        "auth.token": ["zh-CN": "访问令牌", "en-US": "Access token"],
        "auth.status": ["zh-CN": "认证状态", "en-US": "Authentication status"],
        "auth.required": ["zh-CN": "需要令牌", "en-US": "Token required"],
        "auth.notRequired": ["zh-CN": "无需令牌", "en-US": "No token required"],
        "auth.authenticated": ["zh-CN": "已认证", "en-US": "Authenticated"],
        "auth.unauthenticated": ["zh-CN": "未认证", "en-US": "Not authenticated"],
        "auth.signIn": ["zh-CN": "验证并连接", "en-US": "Verify and connect"],
        "auth.signOut": ["zh-CN": "退出登录", "en-US": "Sign out"],
        "auth.invalidToken": ["zh-CN": "令牌无效", "en-US": "Invalid token"],
        "auth.missingToken": ["zh-CN": "缺少令牌", "en-US": "Missing token"],
        "unlock.title": ["zh-CN": "解锁 ctrl", "en-US": "Unlock ctrl"],
        "unlock.subtitle": ["zh-CN": "输入服务器令牌以继续", "en-US": "Enter the server token to continue"],
        "unlock.tokenLabel": ["zh-CN": "服务器令牌", "en-US": "Server token"],
        "unlock.tokenPlaceholder": ["zh-CN": "粘贴令牌", "en-US": "Paste token"],
        "unlock.submit": ["zh-CN": "解锁", "en-US": "Unlock"],
        "unlock.hint": ["zh-CN": "令牌位于服务器数据目录的 auth-token 文件", "en-US": "The token lives in the auth-token file in the server data directory"],
        "unlock.failed": ["zh-CN": "解锁失败，请重试", "en-US": "Unlock failed. Try again."],
        "unlock.required": ["zh-CN": "此服务器需要令牌", "en-US": "This server requires a token"],
        "unlock.noAuth": ["zh-CN": "此服务器无需令牌", "en-US": "This server does not require a token"],
        "unlock.offline": ["zh-CN": "无法连接服务器，请检查地址", "en-US": "Unable to reach the server. Check the address."],
        "pair.title": ["zh-CN": "设备配对", "en-US": "Device pairing"],
        "pair.subtitle": ["zh-CN": "在浏览器中批准此设备", "en-US": "Approve this device in your browser"],
        "pair.codeLabel": ["zh-CN": "配对码", "en-US": "Pairing code"],
        "pair.codePlaceholder": ["zh-CN": "输入 8 位配对码", "en-US": "Enter the 8-character pairing code"],
        "pair.start": ["zh-CN": "开始配对", "en-US": "Start pairing"],
        "pair.waiting": ["zh-CN": "等待批准", "en-US": "Waiting for approval"],
        "pair.pending": ["zh-CN": "等待批准", "en-US": "Pending approval"],
        "pair.approved": ["zh-CN": "已批准", "en-US": "Approved"],
        "pair.expired": ["zh-CN": "配对码已过期", "en-US": "The pairing code has expired"],
        "pair.codeInvalid": ["zh-CN": "配对码无效", "en-US": "Invalid pairing code"],
        "pair.instruction": ["zh-CN": "请在已登录的浏览器中打开链接并确认配对", "en-US": "Open the link in a signed-in browser and confirm the pairing"],
        "pair.retry": ["zh-CN": "重试配对", "en-US": "Retry pairing"],
        "pair.cancel": ["zh-CN": "取消配对", "en-US": "Cancel pairing"],
        "sessions.title": ["zh-CN": "会话", "en-US": "Sessions"],
        "sessions.empty": ["zh-CN": "暂无会话", "en-US": "No sessions yet"],
        "sessions.refresh": ["zh-CN": "刷新会话", "en-US": "Refresh sessions"],
        "sessions.loading": ["zh-CN": "正在加载会话", "en-US": "Loading sessions"],
        "sessions.count": ["zh-CN": "会话数量", "en-US": "Session count"],
        "sessions.serverTime": ["zh-CN": "服务器时间", "en-US": "Server time"],
        "sessions.clockOffset": ["zh-CN": "时钟偏移", "en-US": "Clock offset"],
        "sessions.rtt": ["zh-CN": "时间往返", "en-US": "Time RTT"],
        "sessions.noMessages": ["zh-CN": "暂无消息", "en-US": "No messages"],
        "sessions.messages": ["zh-CN": "会话消息", "en-US": "Session messages"],
        "sessions.configureServer": ["zh-CN": "请先在设置中配置服务器", "en-US": "Configure the server in Settings first."],
        "focus.title": ["zh-CN": "焦点", "en-US": "Focus"],
        "focus.detail": ["zh-CN": "焦点详情", "en-US": "Focus detail"],
        "focus.empty": ["zh-CN": "暂无焦点", "en-US": "No focus items"],
        "focus.unreadOnly": ["zh-CN": "仅未读", "en-US": "Unread only"],
        "focus.items": ["zh-CN": "焦点条目", "en-US": "Focus items"],
        "focus.unreadCount": ["zh-CN": "未读数量", "en-US": "Unread count"],
        "focus.parent": ["zh-CN": "父级", "en-US": "Parent"],
        "focus.refresh": ["zh-CN": "刷新焦点", "en-US": "Refresh focus"],
        "focus.filterPlaceholder": ["zh-CN": "筛选焦点", "en-US": "Filter focuses"],
        "focus.messages": ["zh-CN": "焦点消息", "en-US": "Focus messages"],
        "focus.noMessages": ["zh-CN": "暂无焦点消息", "en-US": "No focus messages"],
        "focus.events": ["zh-CN": "焦点事件", "en-US": "Focus events"],
        "focus.loading": ["zh-CN": "正在加载焦点", "en-US": "Loading focus"],
        "focus.state": ["zh-CN": "焦点状态", "en-US": "Focus state"],
        "focus.updatedAt": ["zh-CN": "更新时间", "en-US": "Updated at"],
        "focus.pullRefresh": ["zh-CN": "下拉或点击刷新", "en-US": "Pull to refresh or tap refresh"],
        "focus.allMachines": ["zh-CN": "全部机器", "en-US": "All machines"],
        "focus.machine": ["zh-CN": "机器", "en-US": "Machine"],
        "focus.localMachine": ["zh-CN": "本机", "en-US": "Local"],
        "focus.filterAll": ["zh-CN": "全部", "en-US": "All"],
        "focus.filterRunning": ["zh-CN": "运行", "en-US": "Running"],
        "focus.filterWaiting": ["zh-CN": "等待", "en-US": "Waiting"],
        "focus.filterDone": ["zh-CN": "完成", "en-US": "Done"],
        "focus.filterUnread": ["zh-CN": "未读", "en-US": "Unread"],
        "focus.machineFilterLabel": ["zh-CN": "按机器筛选", "en-US": "Filter by machine"],
        "focus.noMatch": ["zh-CN": "没有匹配的 Focus", "en-US": "No matching Focus"],
        "focus.clearSearch": ["zh-CN": "清空搜索", "en-US": "Clear search"],
        "focus.clearFilters": ["zh-CN": "重置筛选", "en-US": "Reset filters"],
        "focus.detailOverview": ["zh-CN": "概览", "en-US": "Overview"],
        "focus.detailDelivery": ["zh-CN": "交付", "en-US": "Delivery"],
        "focus.detailMessages": ["zh-CN": "对话", "en-US": "Conversation"],
        "focus.checks": ["zh-CN": "检查", "en-US": "Checks"],
        "focus.evidence": ["zh-CN": "证据", "en-US": "Evidence"],
        "focus.noDeliverable": ["zh-CN": "暂无交付内容", "en-US": "No deliverable yet"],
        "focus.noEvidence": ["zh-CN": "暂无证据", "en-US": "No evidence yet"],
        "focus.noChecks": ["zh-CN": "暂无检查", "en-US": "No checks"],
        "focus.noStages": ["zh-CN": "暂无阶段信息", "en-US": "No stage progress yet"],
        "focus.stageProgress": ["zh-CN": "阶段进度", "en-US": "Stage progress"],
        "focus.usage.calls": ["zh-CN": "调用", "en-US": "Calls"],
        "focus.usage.totalTokens": ["zh-CN": "总 Token", "en-US": "Total tokens"],
        "focus.usage.promptTokens": ["zh-CN": "输入 Token", "en-US": "Prompt tokens"],
        "focus.usage.completionTokens": ["zh-CN": "输出 Token", "en-US": "Completion tokens"],
        "focus.usage.cachedTokens": ["zh-CN": "缓存读取", "en-US": "Cached tokens"],
        "focus.usage.steps": ["zh-CN": "步骤", "en-US": "Steps"],
        "focus.usage.cacheRate": ["zh-CN": "缓存命中", "en-US": "Cache hit"],
        "focus.usage.durationMs": ["zh-CN": "耗时", "en-US": "Duration"],
        "focus.usage.avgMs": ["zh-CN": "平均耗时", "en-US": "Avg duration"],
        "focus.usage.ttftMs": ["zh-CN": "首字延迟", "en-US": "First token"],
        "focus.usage.okCalls": ["zh-CN": "成功调用", "en-US": "Successful calls"],
        "focus.usage.errorCalls": ["zh-CN": "失败调用", "en-US": "Failed calls"],
        "settings.title": ["zh-CN": "设置", "en-US": "Settings"],
        "settings.connection": ["zh-CN": "连接", "en-US": "Connection"],
        "settings.status": ["zh-CN": "状态", "en-US": "Status"],
        "settings.serverSettings": ["zh-CN": "服务器设置", "en-US": "Server settings"],
        "settings.serverURL": ["zh-CN": "服务器地址", "en-US": "Server URL"],
        "settings.bearerToken": ["zh-CN": "访问令牌", "en-US": "Access token"],
        "settings.saveAndConnect": ["zh-CN": "保存并连接", "en-US": "Save and connect"],
        "settings.reload": ["zh-CN": "重新加载设置", "en-US": "Reload settings"],
        "settings.loading": ["zh-CN": "正在加载设置", "en-US": "Loading settings"],
        "settings.empty": ["zh-CN": "暂无设置", "en-US": "No settings loaded"],
        "settings.auth": ["zh-CN": "认证", "en-US": "Authentication"],
        "settings.sse": ["zh-CN": "实时流", "en-US": "Live stream"],
        "settings.lastTopic": ["zh-CN": "最新主题", "en-US": "Last topic"],
        "settings.lastFrame": ["zh-CN": "最新帧", "en-US": "Last frame"],
        "settings.clockOffset": ["zh-CN": "时钟偏移", "en-US": "Clock offset"],
        "settings.timeRTT": ["zh-CN": "时间往返", "en-US": "Time RTT"],
        "settings.appearance": ["zh-CN": "外观", "en-US": "Appearance"],
        "settings.theme": ["zh-CN": "主题", "en-US": "Theme"],
        "settings.palette": ["zh-CN": "色系", "en-US": "Palette"],
        "settings.language": ["zh-CN": "语言", "en-US": "Language"],
        "settings.serverTime": ["zh-CN": "服务器时间", "en-US": "Server time"],
        "settings.advanced": ["zh-CN": "高级", "en-US": "Advanced"],
        "settings.account": ["zh-CN": "账户与会话", "en-US": "Account & session"],
        "settings.diagnostics": ["zh-CN": "连接诊断", "en-US": "Diagnostics"],
        "settings.serverInfo": ["zh-CN": "服务器与会话", "en-US": "Server & session"],
        "settings.noServerSettings": ["zh-CN": "没有服务器设置", "en-US": "No server settings"],
        "theme.label": ["zh-CN": "主题", "en-US": "Theme"],
        "theme.auto": ["zh-CN": "跟随系统", "en-US": "Follow system"],
        "theme.light": ["zh-CN": "浅色", "en-US": "Light"],
        "theme.dark": ["zh-CN": "深色", "en-US": "Dark"],
        "theme.picker": ["zh-CN": "选择主题", "en-US": "Choose theme"],
        "palette.label": ["zh-CN": "色系", "en-US": "Palette"],
        "palette.candy": ["zh-CN": "糖果", "en-US": "Candy"],
        "palette.terracotta": ["zh-CN": "陶土", "en-US": "Terracotta"],
        "palette.forest": ["zh-CN": "森林", "en-US": "Forest"],
        "palette.dusk": ["zh-CN": "暮紫", "en-US": "Dusk"],
        "palette.picker": ["zh-CN": "选择色系", "en-US": "Choose palette"],
        "language.label": ["zh-CN": "语言", "en-US": "Language"],
        "language.auto": ["zh-CN": "自动（跟随系统）", "en-US": "Auto (follow system)"],
        "language.zhCN": ["zh-CN": "简体中文", "en-US": "Simplified Chinese"],
        "language.enUS": ["zh-CN": "英语", "en-US": "English"],
        "language.picker": ["zh-CN": "选择语言", "en-US": "Choose language"],
        "state.unknown": ["zh-CN": "未知", "en-US": "Unknown"],
        "state.checking": ["zh-CN": "检查中", "en-US": "Checking"],
        "state.authenticated": ["zh-CN": "已认证", "en-US": "Authenticated"],
        "state.required": ["zh-CN": "需要认证", "en-US": "Authentication required"],
        "state.failed": ["zh-CN": "失败", "en-US": "Failed"],
        "state.connected": ["zh-CN": "已连接", "en-US": "Connected"],
        "state.connecting": ["zh-CN": "连接中", "en-US": "Connecting"],
        "state.reconnecting": ["zh-CN": "重连中", "en-US": "Reconnecting"],
        "state.disconnected": ["zh-CN": "已断开", "en-US": "Disconnected"],
        "state.loading": ["zh-CN": "加载中", "en-US": "Loading"],
        "state.ready": ["zh-CN": "就绪", "en-US": "Ready"],
        "state.empty": ["zh-CN": "空", "en-US": "Empty"],
        "state.offline": ["zh-CN": "离线", "en-US": "Offline"],
        "state.running": ["zh-CN": "运行中", "en-US": "Running"],
        "state.done": ["zh-CN": "已完成", "en-US": "Done"],
        "state.blocked": ["zh-CN": "已阻塞", "en-US": "Blocked"],
        "state.idle": ["zh-CN": "空闲", "en-US": "Idle"],
        "state.queued": ["zh-CN": "排队中", "en-US": "Queued"],
        "state.active": ["zh-CN": "活跃", "en-US": "Active"],
        "state.open": ["zh-CN": "待处理", "en-US": "Open"],
        "state.dropped": ["zh-CN": "已丢弃", "en-US": "Dropped"],
        "state.review": ["zh-CN": "待复核", "en-US": "Needs review"],
        "state.waitingHuman": ["zh-CN": "等你处理", "en-US": "Waiting for you"],
        "state.paused": ["zh-CN": "已暂停", "en-US": "Paused"],
        "errors.title": ["zh-CN": "错误", "en-US": "Error"],
        "errors.generic": ["zh-CN": "出错了", "en-US": "Something went wrong"],
        "errors.unknown": ["zh-CN": "未知错误", "en-US": "Unknown error"],
        "errors.unauthorized": ["zh-CN": "认证失败，请重新输入令牌", "en-US": "Authentication failed. Enter the token again."],
        "errors.forbidden": ["zh-CN": "没有权限执行此操作", "en-US": "You do not have permission to do that."],
        "errors.notFound": ["zh-CN": "未找到请求的资源", "en-US": "The requested resource was not found."],
        "errors.timeout": ["zh-CN": "请求超时，请重试", "en-US": "The request timed out. Try again."],
        "errors.rateLimited": ["zh-CN": "请求过于频繁，请稍后重试", "en-US": "Too many requests. Try again later."],
        "errors.server": ["zh-CN": "服务器错误，请稍后重试", "en-US": "Server error. Try again later."],
        "errors.transport": ["zh-CN": "网络连接失败，请检查服务器地址", "en-US": "The network request failed. Check the server address."],
        "errors.decoding": ["zh-CN": "响应格式无效", "en-US": "The response could not be decoded."],
        "errors.invalidResponse": ["zh-CN": "无效的服务器响应", "en-US": "Invalid server response."],
        "errors.invalidURL": ["zh-CN": "服务器地址无效", "en-US": "Invalid server URL."],
        "errors.encoding": ["zh-CN": "请求编码失败", "en-US": "Request encoding failed."],
        "errors.cancelled": ["zh-CN": "操作已取消", "en-US": "The operation was cancelled."],
        "errors.missingToken": ["zh-CN": "缺少访问令牌", "en-US": "Missing access token."],
        "errors.invalidToken": ["zh-CN": "访问令牌无效", "en-US": "Invalid access token."],
        "errors.sseDisconnected": ["zh-CN": "实时连接已断开", "en-US": "The live connection was interrupted."],
        "errors.http": ["zh-CN": "请求失败（HTTP {code}）", "en-US": "Request failed (HTTP {code})"],
        "actions.retry": ["zh-CN": "重试", "en-US": "Retry"],
        "actions.cancel": ["zh-CN": "取消", "en-US": "Cancel"],
        "actions.ok": ["zh-CN": "确定", "en-US": "OK"],
        "actions.close": ["zh-CN": "关闭", "en-US": "Close"],
        "actions.save": ["zh-CN": "保存", "en-US": "Save"],
        "actions.refresh": ["zh-CN": "刷新", "en-US": "Refresh"],
        "actions.back": ["zh-CN": "返回", "en-US": "Back"],
        "actions.continue": ["zh-CN": "继续", "en-US": "Continue"],
        "actions.skip": ["zh-CN": "跳过", "en-US": "Skip"],
        "actions.done": ["zh-CN": "完成", "en-US": "Done"],
        "actions.copy": ["zh-CN": "复制", "en-US": "Copy"],
        "actions.copied": ["zh-CN": "已复制", "en-US": "Copied"],
        "actions.copyID": ["zh-CN": "复制 ID", "en-US": "Copy ID"],
        "actions.copyTitle": ["zh-CN": "复制标题", "en-US": "Copy title"],
        "actions.dismiss": ["zh-CN": "忽略", "en-US": "Dismiss"],
        "actions.signIn": ["zh-CN": "登录", "en-US": "Sign in"],
        "actions.signOut": ["zh-CN": "退出登录", "en-US": "Sign out"],
        "actions.reload": ["zh-CN": "重新加载", "en-US": "Reload"],
        "actions.learnMore": ["zh-CN": "了解更多", "en-US": "Learn more"],
        "timeline.title": ["zh-CN": "时间线", "en-US": "Timeline"],
        "timeline.empty": ["zh-CN": "暂无时间线内容", "en-US": "No timeline items yet"],
        "timeline.loading": ["zh-CN": "正在加载时间线", "en-US": "Loading timeline"],
        "timeline.earlier": ["zh-CN": "更早", "en-US": "Earlier"],
        "timeline.now": ["zh-CN": "现在", "en-US": "Now"],
        "timeline.jumpLatest": ["zh-CN": "跳到最新", "en-US": "Jump to latest"],
        "timeline.messages": ["zh-CN": "消息", "en-US": "Messages"],
        "timeline.events": ["zh-CN": "事件", "en-US": "Events"],
        "timeline.toolCalls": ["zh-CN": "工具调用", "en-US": "Tool calls"],
        "time.justNow": ["zh-CN": "刚刚", "en-US": "Just now"],
        "onboarding.title": ["zh-CN": "首次引导", "en-US": "Welcome to ctrl"],
        "onboarding.welcome": ["zh-CN": "欢迎", "en-US": "Welcome"],
        "onboarding.provider": ["zh-CN": "模型", "en-US": "Model"],
        "onboarding.preferences": ["zh-CN": "偏好", "en-US": "Preferences"],
        "onboarding.firstMessage": ["zh-CN": "消息", "en-US": "Message"],
        "onboarding.skip": ["zh-CN": "跳过引导", "en-US": "Skip onboarding"],
        "onboarding.start": ["zh-CN": "开始设置", "en-US": "Start setup"],
        "onboarding.back": ["zh-CN": "上一步", "en-US": "Back"],
        "onboarding.next": ["zh-CN": "下一步", "en-US": "Next"],
        "onboarding.continueAction": ["zh-CN": "继续", "en-US": "Continue"],
        "onboarding.finish": ["zh-CN": "完成引导", "en-US": "Finish onboarding"],
        "onboarding.providerSkipped": ["zh-CN": "已跳过模型配置", "en-US": "Model setup skipped"],
        "onboarding.dataDir": ["zh-CN": "数据目录", "en-US": "Data directory"],
        "onboarding.workspace": ["zh-CN": "工作区", "en-US": "Workspace"],
        "onboarding.status": ["zh-CN": "引导状态", "en-US": "Onboarding status"],
        "onboarding.progress": ["zh-CN": "设置进度", "en-US": "Setup progress"],
        "onboarding.stepWelcome": ["zh-CN": "欢迎", "en-US": "Welcome"],
        "onboarding.stepProvider": ["zh-CN": "模型", "en-US": "Model"],
        "onboarding.stepPreferences": ["zh-CN": "偏好", "en-US": "Preferences"],
        "onboarding.stepFirstMessage": ["zh-CN": "消息", "en-US": "Message"],
        "onboarding.complete": ["zh-CN": "已完成", "en-US": "Completed"],
        "onboarding.pending": ["zh-CN": "进行中", "en-US": "In progress"],
        "onboarding.skipped": ["zh-CN": "已跳过", "en-US": "Skipped"],
        "onboarding.firstMessageHint": ["zh-CN": "发送第一条消息以完成引导", "en-US": "Send your first message to finish onboarding."],
        "onboarding.configureModel": ["zh-CN": "配置模型", "en-US": "Configure a model"],
        "onboarding.replay": ["zh-CN": "重新查看引导", "en-US": "Replay onboarding"],
        "a11y.language": ["zh-CN": "语言", "en-US": "Language"],
        "a11y.languageOption": ["zh-CN": "{0}：{1}", "en-US": "{0}: {1}"],
        "a11y.navigation": ["zh-CN": "导航", "en-US": "Navigation"],
        "a11y.settings": ["zh-CN": "设置", "en-US": "Settings"],
        "a11y.refresh": ["zh-CN": "刷新", "en-US": "Refresh"],
        "a11y.signOut": ["zh-CN": "退出登录", "en-US": "Sign out"],
        "a11y.status": ["zh-CN": "连接状态", "en-US": "Connection status"],
        "a11y.themePicker": ["zh-CN": "选择主题", "en-US": "Choose theme"],
        "a11y.palettePicker": ["zh-CN": "选择色系", "en-US": "Choose palette"],
        "a11y.languagePicker": ["zh-CN": "选择语言", "en-US": "Choose language"],
        "a11y.focusRow": ["zh-CN": "焦点条目", "en-US": "Focus item"],
        "a11y.unreadBadge": ["zh-CN": "未读标记", "en-US": "Unread badge"],
        "a11y.loading": ["zh-CN": "正在加载", "en-US": "Loading"],
        "a11y.errorBanner": ["zh-CN": "错误提示", "en-US": "Error message"],
        "a11y.pairCode": ["zh-CN": "配对码", "en-US": "Pairing code"],
        "a11y.timeline": ["zh-CN": "时间线", "en-US": "Timeline"],
        "a11y.toggleSidebar": ["zh-CN": "切换侧栏", "en-US": "Toggle sidebar"],
        "a11y.close": ["zh-CN": "关闭", "en-US": "Close"],
        "a11y.focusSearch": ["zh-CN": "搜索 Focus", "en-US": "Search Focus"],
        "a11y.focusFilter": ["zh-CN": "状态筛选", "en-US": "State filter"],
        "a11y.machineFilter": ["zh-CN": "机器筛选", "en-US": "Machine filter"],
        "accessibility.navigation": ["zh-CN": "应用导航", "en-US": "App navigation"],
        "accessibility.settingsButton": ["zh-CN": "设置按钮", "en-US": "Settings button"],
        "accessibility.refreshButton": ["zh-CN": "刷新按钮", "en-US": "Refresh button"],
        "accessibility.signOutButton": ["zh-CN": "退出登录按钮", "en-US": "Sign out button"],
        "accessibility.statusBadge": ["zh-CN": "状态徽标", "en-US": "Status badge"],
        "accessibility.themePicker": ["zh-CN": "主题选择器", "en-US": "Theme picker"],
        "accessibility.palettePicker": ["zh-CN": "色系选择器", "en-US": "Palette picker"],
        "accessibility.languagePicker": ["zh-CN": "语言选择器", "en-US": "Language picker"],
        "accessibility.unreadBadge": ["zh-CN": "未读徽标", "en-US": "Unread badge"],
        "accessibility.loadingIndicator": ["zh-CN": "加载指示器", "en-US": "Loading indicator"],
        "accessibility.errorBanner": ["zh-CN": "错误横幅", "en-US": "Error banner"],
        "accessibility.pairCodeField": ["zh-CN": "配对码输入框", "en-US": "Pairing code field"],
        "accessibility.timelineList": ["zh-CN": "时间线列表", "en-US": "Timeline list"],
        "timeline.user": ["zh-CN": "用户", "en-US": "User"],
        "timeline.assistant": ["zh-CN": "助手", "en-US": "Assistant"],
        "timeline.main": ["zh-CN": "主代理", "en-US": "Main"],
        "timeline.system": ["zh-CN": "系统", "en-US": "System"],
        "timeline.thinking": ["zh-CN": "思考", "en-US": "Thinking"],
        "timeline.arguments": ["zh-CN": "参数", "en-US": "Arguments"],
        "timeline.toolOutput": ["zh-CN": "输出", "en-US": "Output"],
        "timeline.details": ["zh-CN": "详情", "en-US": "Details"],
        "timeline.duration": ["zh-CN": "耗时", "en-US": "Duration"],
        "timeline.compaction": ["zh-CN": "压缩", "en-US": "Compaction"],
        "timeline.memoryWrite": ["zh-CN": "记忆写入", "en-US": "Memory write"],
        "actions.find": ["zh-CN": "查找焦点", "en-US": "Find focus"],
        "actions.code": ["zh-CN": "代码", "en-US": "Code"],
        "settings.overridden": ["zh-CN": "已修改", "en-US": "Modified"],
        "settings.restartRequired": ["zh-CN": "需重启", "en-US": "Restart required"],
        "settings.group.core": ["zh-CN": "核心", "en-US": "Core"],
        "settings.group.model": ["zh-CN": "模型", "en-US": "Model"],
        "settings.group.automation": ["zh-CN": "自动化", "en-US": "Automation"],
        "settings.group.other": ["zh-CN": "其他", "en-US": "Other"],
        "settings.shortcuts": ["zh-CN": "键盘快捷键", "en-US": "Keyboard shortcuts"],
        "palette.title": ["zh-CN": "命令面板", "en-US": "Command palette"],
        "palette.placeholder": ["zh-CN": "搜索命令、会话或焦点", "en-US": "Search commands, sessions, and focus"],
        "palette.section.navigation": ["zh-CN": "导航", "en-US": "Navigation"],
        "palette.section.actions": ["zh-CN": "动作", "en-US": "Actions"],
        "palette.section.focus": ["zh-CN": "焦点", "en-US": "Focus"],
        "palette.empty": ["zh-CN": "没有匹配的命令", "en-US": "No matching commands"],
        "palette.hint.navigate": ["zh-CN": "上下选择", "en-US": "Arrow keys to navigate"],
        "palette.hint.open": ["zh-CN": "回车打开", "en-US": "Enter to open"],
        "palette.hint.close": ["zh-CN": "退出", "en-US": "Esc to close"],
        "palette.action.light": ["zh-CN": "切换为浅色", "en-US": "Switch to light"],
        "palette.action.dark": ["zh-CN": "切换为深色", "en-US": "Switch to dark"],
        "palette.action.palette": ["zh-CN": "切换色系", "en-US": "Cycle palette"],
        "palette.action.refresh": ["zh-CN": "刷新当前页面", "en-US": "Refresh current page"],
        "palette.action.find": ["zh-CN": "搜索焦点", "en-US": "Search focus"],
        "palette.open": ["zh-CN": "打开命令面板", "en-US": "Open command palette"],
        "focus.detailEmpty": ["zh-CN": "选择一个焦点查看详情", "en-US": "Select a focus to view details"],
        "sidebar.workspace": ["zh-CN": "工作区", "en-US": "Workspace"],
        "sidebar.connection": ["zh-CN": "连接", "en-US": "Connection"],
        "language.autoShort": ["zh-CN": "自动", "en-US": "Auto"],
        "language.zhCNShort": ["zh-CN": "中文", "en-US": "Chinese"],
        "a11y.commandPalette": ["zh-CN": "命令面板", "en-US": "Command palette"],
        "a11y.closeCommandPalette": ["zh-CN": "关闭命令面板", "en-US": "Close command palette"],
        "accessibility.focusRow": ["zh-CN": "焦点行", "en-US": "Focus row"],
        "deck.tab.deliver": ["zh-CN": "交付", "en-US": "Delivery"],
        "deck.tab.evidence": ["zh-CN": "证据", "en-US": "Evidence"],
        "deck.tab.talk": ["zh-CN": "对话", "en-US": "Chat"],
        "deck.tab.run": ["zh-CN": "运行", "en-US": "Run"],
        "deck.backToList": ["zh-CN": "返回列表", "en-US": "Back to list"],
        "deck.back": ["zh-CN": "返回", "en-US": "Back"],
        "deck.close": ["zh-CN": "关闭", "en-US": "Close"],
        "deck.copyId": ["zh-CN": "复制 Focus ID", "en-US": "Copy Focus ID"],
        "deck.copyIdFull": ["zh-CN": "复制完整 Focus ID：{0}", "en-US": "Copy full Focus ID: {0}"],
        "deck.chatWithAgent": ["zh-CN": "和 agent 对话", "en-US": "Chat with agent"],
        "deck.allFields": ["zh-CN": "全部字段", "en-US": "All fields"],
        "deck.openAllFields": ["zh-CN": "打开全部字段", "en-US": "Open all fields"],
        "deck.closeAllFields": ["zh-CN": "关闭全部字段", "en-US": "Close all fields"],
        "deck.allFieldsTitle": ["zh-CN": "全部字段 · {0}", "en-US": "All fields · {0}"],
        "deck.fieldsCount": ["zh-CN": "{0} / {1} 字段", "en-US": "{0} / {1} fields"],
        "deck.fieldsSearch": ["zh-CN": "过滤字段名或值…", "en-US": "Filter field names or values…"],
        "deck.fieldsSearchLabel": ["zh-CN": "过滤字段", "en-US": "Filter fields"],
        "deck.copy": ["zh-CN": "复制", "en-US": "Copy"],
        "deck.copyFull": ["zh-CN": "复制{0}全文", "en-US": "Copy full {0}"],
        "deck.copied": ["zh-CN": "已复制", "en-US": "Copied"],
        "deck.markRead": ["zh-CN": "标记已读", "en-US": "Mark as read"],
        "deck.markComplete": ["zh-CN": "标记完成", "en-US": "Mark complete"],
        "deck.answer": ["zh-CN": "回答", "en-US": "Answer"],
        "deck.reopen": ["zh-CN": "重开", "en-US": "Reopen"],
        "deck.drop": ["zh-CN": "放弃", "en-US": "Drop"],
        "deck.stop": ["zh-CN": "停止", "en-US": "Stop"],
        "deck.confirm": ["zh-CN": "确认", "en-US": "Confirm"],
        "deck.cancel": ["zh-CN": "取消", "en-US": "Cancel"],
        "deck.dropReason": ["zh-CN": "为什么放弃（reason）", "en-US": "Why drop (reason)"],
        "deck.actions": ["zh-CN": "操作", "en-US": "Actions"],
        "deck.actionFailed": ["zh-CN": "操作失败：{0}", "en-US": "Action failed: {0}"],
        "deck.status": ["zh-CN": "状态", "en-US": "Status"],
        "deck.stage": ["zh-CN": "阶段", "en-US": "Stage"],
        "deck.run": ["zh-CN": "运行", "en-US": "Run"],
        "deck.updated": ["zh-CN": "更新", "en-US": "Updated"],
        "deck.role": ["zh-CN": "角色", "en-US": "Role"],
        "deck.unread": ["zh-CN": "未读", "en-US": "Unread"],
        "deck.waitingForAnswer": ["zh-CN": "等你回答", "en-US": "Waiting for your answer"],
        "deck.running": ["zh-CN": "在跑", "en-US": "Running"],
        "deck.readyToDispatch": ["zh-CN": "可派单", "en-US": "Ready to dispatch"],
        "deck.notReady": ["zh-CN": "未就绪", "en-US": "Not ready"],
        "deck.ended": ["zh-CN": "已结束", "en-US": "Ended"],
        "deck.updatedAt": ["zh-CN": "更新于 {0}", "en-US": "Updated at {0}"],
        "deck.source": ["zh-CN": "来源", "en-US": "Source"],
        "deck.stepsRun": ["zh-CN": "{0} 步", "en-US": "{0} steps"],
        "deck.noTelemetryShort": ["zh-CN": "无遥测", "en-US": "No telemetry"],
        "deck.state.doing": ["zh-CN": "在跑", "en-US": "Running"],
        "deck.state.open": ["zh-CN": "待做", "en-US": "To do"],
        "deck.state.queued": ["zh-CN": "排队", "en-US": "Queued"],
        "deck.state.blocked": ["zh-CN": "卡住", "en-US": "Blocked"],
        "deck.state.waiting": ["zh-CN": "等待中", "en-US": "Waiting"],
        "deck.state.review": ["zh-CN": "待复核", "en-US": "Needs review"],
        "deck.state.done": ["zh-CN": "已完成", "en-US": "Done"],
        "deck.state.dropped": ["zh-CN": "已放弃", "en-US": "Dropped"],
        "deck.state.failed": ["zh-CN": "失败", "en-US": "Failed"],
        "deck.state.stopped": ["zh-CN": "已停止", "en-US": "Stopped"],
        "deck.deliverable": ["zh-CN": "交付产物", "en-US": "Deliverable"],
        "deck.noDeliverable": ["zh-CN": "无交付产物", "en-US": "No deliverables"],
        "deck.htmlPreview": ["zh-CN": "HTML 预览", "en-US": "HTML preview"],
        "deck.fullTask": ["zh-CN": "任务全文", "en-US": "Full task text"],
        "deck.goal": ["zh-CN": "目标", "en-US": "Goal"],
        "deck.progress": ["zh-CN": "进度", "en-US": "Progress"],
        "deck.acceptance": ["zh-CN": "验收检查", "en-US": "Acceptance"],
        "deck.evidence": ["zh-CN": "证据", "en-US": "Evidence"],
        "deck.noEvidence": ["zh-CN": "暂无证据", "en-US": "No evidence yet"],
        "deck.noChecks": ["zh-CN": "暂无验收检查", "en-US": "No acceptance checks"],
        "deck.evidenceCount": ["zh-CN": "展开全部 {0} 条证据", "en-US": "Show all {0} evidence items"],
        "deck.collapseEvidence": ["zh-CN": "收起证据", "en-US": "Collapse evidence"],
        "deck.deployRequired": ["zh-CN": "需要部署：完成后要确认线上生效", "en-US": "Deployment required: confirm it is live when done"],
        "deck.check.command": ["zh-CN": "命令", "en-US": "Command"],
        "deck.check.file": ["zh-CN": "文件", "en-US": "File"],
        "deck.check.url": ["zh-CN": "线上响应", "en-US": "Live response"],
        "deck.check.git": ["zh-CN": "提交", "en-US": "Commit"],
        "deck.check.deploy": ["zh-CN": "线上自证", "en-US": "Live verification"],
        "deck.messagesCount": ["zh-CN": "消息 {0} 条", "en-US": "{0} messages"],
        "deck.openFullChat": ["zh-CN": "打开完整对话", "en-US": "Open full chat"],
        "deck.noMessages": ["zh-CN": "还没有对话记录", "en-US": "No chat history yet"],
        "deck.recentActivity": ["zh-CN": "最近活动 · {0}", "en-US": "Recent activity · {0}"],
        "deck.user": ["zh-CN": "用户", "en-US": "User"],
        "deck.mainAgent": ["zh-CN": "主代理", "en-US": "Main agent"],
        "deck.subagent": ["zh-CN": "子代理", "en-US": "Subagent"],
        "deck.system": ["zh-CN": "系统", "en-US": "System"],
        "deck.signals": ["zh-CN": "信号", "en-US": "Signals"],
        "deck.scheduler": ["zh-CN": "调度", "en-US": "Scheduler"],
        "deck.blockedCount": ["zh-CN": "{0} 项未满足", "en-US": "{0} unmet"],
        "deck.reason": ["zh-CN": "原因", "en-US": "Reason"],
        "deck.acceptanceCount": ["zh-CN": "{0} 项", "en-US": "{0} items"],
        "deck.evidenceItems": ["zh-CN": "{0} 条", "en-US": "{0} items"],
        "deck.deploy": ["zh-CN": "部署", "en-US": "Deploy"],
        "deck.deploymentRequired": ["zh-CN": "需要上线", "en-US": "Deployment required"],
        "deck.noDeploymentNeeded": ["zh-CN": "不需要上线", "en-US": "No deployment needed"],
        "deck.jobsSummary": ["zh-CN": "{0} 在跑 · {1} 总计", "en-US": "{0} running · {1} total"],
        "deck.job": ["zh-CN": "任务", "en-US": "job"],
        "deck.workers": ["zh-CN": "worker agent · {0} 个", "en-US": "Worker agents · {0}"],
        "deck.noWorkerAgent": ["zh-CN": "没有 worker agent", "en-US": "No worker agent"],
        "deck.telemetry": ["zh-CN": "遥测", "en-US": "Telemetry"],
        "deck.noTelemetryData": ["zh-CN": "暂无遥测数据", "en-US": "No telemetry data"],
        "deck.telemetry.steps": ["zh-CN": "步骤", "en-US": "Steps"],
        "deck.telemetry.calls": ["zh-CN": "调用", "en-US": "Calls"],
        "deck.telemetry.token": ["zh-CN": "Token 数", "en-US": "Token"],
        "deck.telemetry.cache": ["zh-CN": "缓存", "en-US": "Cache"],
        "deck.telemetry.duration": ["zh-CN": "耗时", "en-US": "Duration"],
        "deck.telemetry.average": ["zh-CN": "平均", "en-US": "Average"],
        "deck.byModel": ["zh-CN": "按模型 · {0}", "en-US": "By model · {0}"],
        "deck.byAgent": ["zh-CN": "按 Agent · {0}", "en-US": "By Agent · {0}"],
        "deck.limits": ["zh-CN": "限额", "en-US": "Limits"],
        "deck.modelRow": ["zh-CN": "{0} 次 · {1} · 缓存 {2}%", "en-US": "{0} calls · {1} · cache {2}%"],
        "deck.receipt": ["zh-CN": "回执", "en-US": "Receipt"],
        "deck.noReceipt": ["zh-CN": "没有交付回执", "en-US": "No delivery receipt"],
        "deck.notYetDelivered": ["zh-CN": "尚未交付", "en-US": "Not yet delivered"],
        "deck.delivered": ["zh-CN": "已交付", "en-US": "Delivered"],
        "deck.unreadDelivery": ["zh-CN": "未读交付", "en-US": "Unread delivery"],
        "deck.readDelivery": ["zh-CN": "已读交付", "en-US": "Read delivery"],
        "deck.readAt": ["zh-CN": "已读 {0}", "en-US": "Read {0}"],
        "deck.viewChatSeq": ["zh-CN": "看对话 · seq {0}", "en-US": "View chat · seq {0}"],
        "deck.info": ["zh-CN": "信息", "en-US": "Info"],
        "deck.delivery": ["zh-CN": "交付", "en-US": "Delivery"],
        "deck.revisions": ["zh-CN": "修订", "en-US": "Revisions"],
        "deck.revision.pending": ["zh-CN": "待生效", "en-US": "Pending"],
        "deck.revision.steered": ["zh-CN": "已注入", "en-US": "Injected"],
        "deck.revision.consumed": ["zh-CN": "已消化", "en-US": "Consumed"],
        "deck.revision.superseded": ["zh-CN": "已作废", "en-US": "Superseded"],
        "deck.revision.append": ["zh-CN": "追加", "en-US": "Append"],
        "deck.revision.redirect": ["zh-CN": "改向", "en-US": "Redirect"],
        "deck.blocked": ["zh-CN": "阻塞", "en-US": "Blocked"],
        "deck.waitingOn": ["zh-CN": "在等", "en-US": "Waiting on"],
        "deck.blockingRecords": ["zh-CN": "阻塞记录", "en-US": "Blocking records"],
        "deck.met": ["zh-CN": "已满足", "en-US": "Met"],
        "deck.notMet": ["zh-CN": "没满足", "en-US": "Not met"],
        "deck.notYetResolved": ["zh-CN": "还没解开", "en-US": "Not yet resolved"],
        "deck.scheduling": ["zh-CN": "调度：{0}", "en-US": "Scheduling: {0}"],
        "deck.subItems": ["zh-CN": "子项", "en-US": "Sub-items"],
        "deck.runningJobs": ["zh-CN": "在跑的 job", "en-US": "Running jobs"],
        "deck.jobHistory": ["zh-CN": "历史 job", "en-US": "Job history"],
        "deck.fullTaskText": ["zh-CN": "任务全文", "en-US": "Full task text"],
        "deck.jobCount": ["zh-CN": "{0} 个 job", "en-US": "{0} jobs"],
        "deck.childrenEmpty": ["zh-CN": "不在这一页", "en-US": "Not on this page"],
        "deck.meta.status": ["zh-CN": "状态", "en-US": "Status"],
        "deck.meta.stage": ["zh-CN": "阶段", "en-US": "Stage"],
        "deck.meta.updated": ["zh-CN": "更新", "en-US": "Updated"],
        "deck.meta.machine": ["zh-CN": "机器", "en-US": "Machine"],
        "deck.meta.directory": ["zh-CN": "目录", "en-US": "Directory"],
        "deck.meta.cwd": ["zh-CN": "工作目录", "en-US": "Working directory"],
        "deck.meta.sessionDir": ["zh-CN": "会话目录", "en-US": "Session directory"],
        "deck.meta.model": ["zh-CN": "模型", "en-US": "Model"],
        "deck.meta.source": ["zh-CN": "来源", "en-US": "Source"],
        "deck.meta.lease": ["zh-CN": "租约", "en-US": "Lease"],
        "deck.meta.relay": ["zh-CN": "接力", "en-US": "Relay"],
        "deck.meta.heartbeat": ["zh-CN": "心跳", "en-US": "Heartbeat"],
        "deck.meta.limits": ["zh-CN": "限额", "en-US": "Limits"],
        "deck.meta.acceptance": ["zh-CN": "验收标准", "en-US": "Acceptance criteria"],
        "deck.meta.stuckAt": ["zh-CN": "卡在", "en-US": "Stuck at"],
        "deck.meta.dropReason": ["zh-CN": "放弃原因", "en-US": "Drop reason"],
        "deck.meta.stopReason": ["zh-CN": "停止原因", "en-US": "Stop reason"],
        "deck.meta.checkpoint": ["zh-CN": "检查点", "en-US": "Checkpoint"],
        "deck.meta.cacheRate": ["zh-CN": "缓存率", "en-US": "Cache rate"],
        "deck.meta.duration": ["zh-CN": "耗时", "en-US": "Duration"],
        "deck.meta.agentUsage": ["zh-CN": "Agent 消耗", "en-US": "Agent usage"],
        "deck.meta.modelUsage": ["zh-CN": "模型消耗", "en-US": "Model usage"],
        "deck.relayRounds": ["zh-CN": "{0} 轮", "en-US": "{0} rounds"],
        "deck.leaseLine": ["zh-CN": "{0} · 至 {1}{2}", "en-US": "{0} · until {1}{2}"],
        "deck.attemptN": ["zh-CN": " · 第 {0} 次", "en-US": " · Attempt {0}"],
        "deck.group.identity": ["zh-CN": "身份", "en-US": "Identity"],
        "deck.group.links": ["zh-CN": "关联", "en-US": "Links"],
        "deck.group.task": ["zh-CN": "任务与目标", "en-US": "Task and goal"],
        "deck.group.stages": ["zh-CN": "阶段与运行环境", "en-US": "Stages & runtime"],
        "deck.group.deliverables": ["zh-CN": "交付与证据", "en-US": "Deliverables and evidence"],
        "deck.group.verification": ["zh-CN": "验收与部署", "en-US": "Verification & deployment"],
        "deck.group.questions": ["zh-CN": "问句与阻塞", "en-US": "Questions and blockers"],
        "deck.group.scheduling": ["zh-CN": "调度与依赖", "en-US": "Scheduling & dependencies"],
        "deck.group.time": ["zh-CN": "时间与回执", "en-US": "Time & receipts"],
        "deck.group.reason": ["zh-CN": "原因与修订", "en-US": "Reason and revisions"],
        "deck.group.usage": ["zh-CN": "用量与统计", "en-US": "Usage & stats"],
        "deck.group.extra": ["zh-CN": "补充字段", "en-US": "Additional fields"],
        "deck.field.read": ["zh-CN": "已读", "en-US": "Read"],
        "deck.field.unread": ["zh-CN": "未读", "en-US": "Unread"],
        "deck.field.actor": ["zh-CN": "focus_actor · 新 actor", "en-US": "focus_actor · new actor"],
        "deck.field.tokens": ["zh-CN": "{0} Token", "en-US": "{0} tokens"],
        "deck.field.cache": ["zh-CN": "缓存 {0}%", "en-US": "Cache {0}%"],
        "deck.field.calls": ["zh-CN": "{0} 次调用", "en-US": "{0} calls"],
        "deck.field.steps": ["zh-CN": "{0} 步", "en-US": "{0} steps"],
        "deck.field.ready": ["zh-CN": "可派单", "en-US": "Ready to dispatch"],
        "deck.field.ended": ["zh-CN": "已结束", "en-US": "Ended"],
        "deck.field.deployRequired": ["zh-CN": "需要上线", "en-US": "Deployment required"],
        "deck.field.noDeploy": ["zh-CN": "不需要上线", "en-US": "No deployment needed"],
        "deck.field.jobsSummary": ["zh-CN": "{0} 在跑 · {1} 总计", "en-US": "{0} running · {1} total"],
        "deck.questions": ["zh-CN": "问句", "en-US": "Questions"],
        "deck.questionPlaceholder": ["zh-CN": "写一句回答…", "en-US": "Type an answer…"],
        "deck.questionReply": ["zh-CN": "回答", "en-US": "Answer"],
        "deck.questionWithdraw": ["zh-CN": "不答，停掉", "en-US": "Don't answer, stop"],
        "deck.questionOptions": ["zh-CN": "选项", "en-US": "Options"],
        "deck.questionFailed": ["zh-CN": "回答提交失败：{0}", "en-US": "Failed to submit answer: {0}"],
        "deck.drawer.listTitle": ["zh-CN": "Focus 列表", "en-US": "Focus"],
        "deck.drawer.detailTitle": ["zh-CN": "Focus 详情", "en-US": "Focus details"],
        "deck.drawer.close": ["zh-CN": "关闭抽屉", "en-US": "Close drawer"],
        "deck.loading": ["zh-CN": "正在加载…", "en-US": "Loading…"],
        "deck.loadingDetail": ["zh-CN": "正在加载 Focus 详情", "en-US": "Loading Focus details"],
        "deck.emptyDetail": ["zh-CN": "选择一个 Focus 查看详情", "en-US": "Select a focus to view details"],
        "deck.retry": ["zh-CN": "重试", "en-US": "Retry"],
        "deck.errorTitle": ["zh-CN": "错误", "en-US": "Error"],
        "deck.canceled": ["zh-CN": "操作已取消", "en-US": "Operation cancelled"],
        "deck.saved": ["zh-CN": "已保存", "en-US": "Saved"],
        "deck.fields.copy": ["zh-CN": "复制", "en-US": "Copy"],
    ]

    public static var keys: [String] {
        catalog.keys.sorted()
    }

    public static func value(_ key: String, language: CtrlLanguage) -> String? {
        guard let entry = catalog[key] else { return nil }
        if let value = entry[language.rawValue], !value.isEmpty {
            return value
        }
        if let fallback = entry[CtrlLanguage.fallback.rawValue], !fallback.isEmpty {
            return fallback
        }
        return nil
    }

    public static func text(_ key: String, language: CtrlLanguage = .zhCN) -> String {
        value(key, language: language) ?? key
    }

    public static func string(_ key: String, language: CtrlLanguage = .zhCN) -> String {
        text(key, language: language)
    }

    public static func translate(_ key: String, language: CtrlLanguage = .zhCN) -> String {
        text(key, language: language)
    }

    public static func localized(_ key: String, language: CtrlLanguage = .zhCN) -> String {
        text(key, language: language)
    }

    public static func table(for language: CtrlLanguage) -> [String: String] {
        var result: [String: String] = [:]
        for (key, entry) in catalog {
            if let value = entry[language.rawValue] {
                result[key] = value
            }
        }
        return result
    }
}

public enum CtrlErrorLocalization {
    public static func message(for error: Error, language: CtrlLanguage = .zhCN) -> String {
        if error is CancellationError {
            return CtrlStrings.text("errors.cancelled", language: language)
        }
        if let authError = error as? CtrlAuthError {
            switch authError {
            case .missingToken:
                return CtrlStrings.text("errors.missingToken", language: language)
            case .invalidToken:
                return CtrlStrings.text("errors.invalidToken", language: language)
            case .unauthorized:
                return CtrlStrings.text("errors.unauthorized", language: language)
            case .transport:
                return CtrlStrings.text("errors.transport", language: language)
            case .server(let code, let body):
                if code == 0 {
                    return CtrlStrings.text("errors.server", language: language)
                }
                return statusMessage(code: code, body: body, language: language)
            }
        }
        if let apiError = error as? CtrlAPIError {
            switch apiError {
            case .status(let code, let body):
                return statusMessage(code: code, body: body, language: language)
            case .transport:
                return CtrlStrings.text("errors.transport", language: language)
            case .decoding:
                return CtrlStrings.text("errors.decoding", language: language)
            case .invalidResponse:
                return CtrlStrings.text("errors.invalidResponse", language: language)
            case .invalidURL:
                return CtrlStrings.text("errors.invalidURL", language: language)
            case .encoding:
                return CtrlStrings.text("errors.encoding", language: language)
            }
        }
        if let sseError = error as? SSEError {
            switch sseError {
            case .invalidResponse:
                return CtrlStrings.text("errors.invalidResponse", language: language)
            case .httpStatus(let code):
                return statusMessage(code: code, body: "", language: language)
            case .disconnected:
                return CtrlStrings.text("errors.sseDisconnected", language: language)
            }
        }
        if let urlError = error as? URLError {
            if urlError.code == .cancelled {
                return CtrlStrings.text("errors.cancelled", language: language)
            }
            return CtrlStrings.text("errors.transport", language: language)
        }
        return CtrlStrings.text("errors.unknown", language: language)
    }

    private static func statusMessage(code: Int, body: String, language: CtrlLanguage) -> String {
        switch code {
        case 401:
            return CtrlStrings.text("errors.unauthorized", language: language)
        case 403:
            return CtrlStrings.text("errors.forbidden", language: language)
        case 404:
            return CtrlStrings.text("errors.notFound", language: language)
        case 408:
            return CtrlStrings.text("errors.timeout", language: language)
        case 429:
            return CtrlStrings.text("errors.rateLimited", language: language)
        case 500...599:
            return CtrlStrings.text("errors.server", language: language)
        default:
            if let server = serverMessage(from: body) {
                return server
            }
            return CtrlStrings.text("errors.http", language: language)
                .replacingOccurrences(of: "{code}", with: String(code))
        }
    }

    private static func serverMessage(from body: String) -> String? {
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let data = trimmed.data(using: .utf8),
           let object = try? JSONSerialization.jsonObject(with: data),
           let dictionary = object as? [String: Any] {
            if let value = dictionary["error"] as? String {
                let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { return text }
            }
            if let value = dictionary["message"] as? String {
                let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { return text }
            }
        }
        return trimmed
    }
}
