const { contextBridge, ipcRenderer } = require('electron');

// 暴露受保护的方法，允许渲染进程使用
contextBridge.exposeInMainWorld('electronAPI', {
    platform: process.platform,
    versions: process.versions,
    // 谱面工程文件后端：渲染进程经此桥把工程数据落到数据根文件。
    // get 返回 { doc: string, audio, cover } 或 null；list/getSummary 返回 JSON 文本（chart-projects 44）；put 的 doc 是已编码 JSON 文本（issue 232）。
    projectStore: {
        get: (id) => ipcRenderer.invoke('project:get', id),
        getSummary: (id) => ipcRenderer.invoke('project:getSummary', id),
        touchLastOpened: (id, now) => ipcRenderer.invoke('project:touchLastOpened', id, now),
        put: (payload) => ipcRenderer.invoke('project:put', payload),
        list: () => ipcRenderer.invoke('project:list'),
        delete: (id) => ipcRenderer.invoke('project:delete', id),
        // 发布（票 11）：工程音频 / 封面的上传引用（路径 + 字节数 + SHA-1），字节不过 IPC
        uploadRefs: (id) => ipcRenderer.invoke('project:uploadRefs', id),
        getLiveBg: (id) => ipcRenderer.invoke('project:getLiveBg', id),
    },
    // issue 118：谱面代码另存为。每次弹出系统保存对话框，不记路径。
    chartCodeExport: {
        saveAs: (payload) => ipcRenderer.invoke('chartCode:saveAs', payload),
    },
    // chart-preview 03：二进制另存（宽图 PNG；07 的视频导出复用）。收 Uint8Array + 建议文件名 + mime，
    // 每次弹系统保存对话框，不记路径。浏览器侧没有这条桥，降级 Blob + <a download>。
    // 票 96：长视频走**流式落盘会话**（open 先弹保存框 / write(offset) 写目标旁的 .part /
    // commit 原子改名 / abort 删 .part）——成片不整块过 IPC，静态宽图仍走 saveBinary 不变。
    preview: {
        saveBinary: (payload) => ipcRenderer.invoke('preview:saveBinary', payload),
        openVideoStream: (payload) => ipcRenderer.invoke('preview:openVideoStream', payload),
        writeVideoStream: (payload) => ipcRenderer.invoke('preview:writeVideoStream', payload),
        commitVideoStream: (payload) => ipcRenderer.invoke('preview:commitVideoStream', payload),
        abortVideoStream: (sessionId) => ipcRenderer.invoke('preview:abortVideoStream', sessionId),
    },
    // issue 117 + 19：数据根（不进设置对象）。open = 打开目录；change = 搬家；claim = 认领已有根。
    dataRoot: {
        get: () => ipcRenderer.invoke('dataRoot:get'),
        open: () => ipcRenderer.invoke('dataRoot:open'),
        change: () => ipcRenderer.invoke('dataRoot:change'),
        claim: () => ipcRenderer.invoke('dataRoot:claim'),
    },
    backgroundSkin: {
        get: () => ipcRenderer.invoke('backgroundSkin:get'),
        put: (bytes) => ipcRenderer.invoke('backgroundSkin:put', bytes),
        clear: () => ipcRenderer.invoke('backgroundSkin:clear'),
    },
    // issue 184 / 208 / ADR-0023 §3：片段库独立存储（数据根下 patterns/patterns.json），不进设置对象。
    // load 无文件 → null；文件损坏由主进程改名 `.broken` 备份后也回 null。saveAll 收片段数组、全量写。
    patternLibrary: {
        load: () => ipcRenderer.invoke('patternLibrary:load'),
        saveAll: (patterns) => ipcRenderer.invoke('patternLibrary:saveAll', patterns),
        // issue 187：整库 / 单条导出。每次弹系统保存对话框，不记路径；取消 → { cancelled: true }。
        saveAs: (payload) => ipcRenderer.invoke('patternLibrary:saveAs', payload),
    },
    // issue 126：窗体 OS 标题栏跟 settings.theme（nativeTheme / backgroundColor）。
    windowChrome: {
        sync: (payload) => ipcRenderer.invoke('windowChrome:sync', payload),
    },
    i18n: {
        setLanguage: (locale) => ipcRenderer.invoke('i18n:setLanguage', locale),
    },
    // bestdori-integration 07 + 14：社区平台的唯一网络出口。renderer 只递 URL + 方法 + 载荷，
    // 主机白名单 / 限流 / Cookie / 素材缓存全在主进程（electron/community/communityNet.cjs + electron/assets/assetCache.cjs）；
    // 二进制落素材缓存（<数据根>/cache/community/），只回路径不回字节。
    // 浏览器侧没有这条桥 = 静态演示版，能力层降级为「平台不可用」。
    communityNet: {
        request: (payload) => ipcRenderer.invoke('communityNet:request', payload),
        cancel: (requestId) => ipcRenderer.invoke('communityNet:cancel', requestId),
    },
    // bestdori-integration 10：会话 Cookie 的加密持久化（safeStorage 在主进程）。
    // 三条通道**都不收也不回凭据**：恢复 / 落盘 / 清除都由主进程从它自己那份内存 jar 做，
    // renderer 只拿到「有没有会话 / 落没落盘」这类布尔（ADR-0011 §3 凭据红线）。
    // 没有第四条：凭据面的接口越小越好，「本机能不能加密」由 persist() 的成败回答。
    communitySession: {
        restore: () => ipcRenderer.invoke('communitySession:restore'),
        persist: () => ipcRenderer.invoke('communitySession:persist'),
        clear: () => ipcRenderer.invoke('communitySession:clear'),
    },
    // 票 39：站外链接的唯一出口 —— 注册 / 找回密码这类「去站点」的入口开系统浏览器
    // （仓里既有的 <a target="_blank"> 在 Electron 里会开应用内无地址栏窗口 = 错形态）。
    // 与上面几条零入参桥不同：这条**必须收 URL**，所以放不放行由主进程校验
    // （electron/community/externalLink.cjs 按两份白名单放行：社区平台 + 产品自有站点，其余一律拒），
    // renderer 递不进任意地址。
    shell: {
        openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
    },
    // bestdori-integration 14 + 18：素材缓存的占用查询 / 清除 / 回收策略推送（设置页「存储与数据」用）。
    // 只有这三条：一条只读统计、一条显式清除、一条策略参数 —— 不暴露缓存内容。
    assetCache: {
        stats: () => ipcRenderer.invoke('assetCache:stats'),
        clear: () => ipcRenderer.invoke('assetCache:clear'),
        configure: (policy) => ipcRenderer.invoke('assetCache:configure', policy),
    },
    // ADR-0019 / 票 01：渲染进程无 fs，日志与轨迹经这两条通道汇聚主进程落盘。
    log: {
        write: (payload) => ipcRenderer.invoke('log:write', payload),
        trail: (payload) => ipcRenderer.invoke('log:trail', payload),
    },
    // ADR-0019 / 票 04：诊断包 zip 由主进程组包并弹保存对话框。
    diagnostics: {
        export: (payload) => ipcRenderer.invoke('diagnostics:export', payload),
    },
    // ADR-0021：应用更新。事件从主进程推过来；检查 / 安装由渲染进程按设置对象里的自动检查发起。
    appUpdate: {
        getState: () => ipcRenderer.invoke('appUpdate:getState'),
        check: () => ipcRenderer.invoke('appUpdate:check'),
        download: () => ipcRenderer.invoke('appUpdate:download'),
        install: () => ipcRenderer.invoke('appUpdate:install'),
        setUpdateSource: (source) => ipcRenderer.invoke('appUpdate:setUpdateSource', source),
        onEvent: (cb) => {
            const listener = (_event, payload) => cb(payload);
            ipcRenderer.on('appUpdate:event', listener);
            return () => ipcRenderer.removeListener('appUpdate:event', listener);
        },
    },
});
