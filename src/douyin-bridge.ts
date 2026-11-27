/**
 * Runs in the page's MAIN world on douyin.com.
 *
 * SPA 导航（feed → 视频页）时，详情数据由页面自身经 XHR/fetch 获取且带
 * a_bogus 签名——扩展侧无法自行构造该签名。此桥只做"记录"：拦截页面自己
 * 发出的接口响应，把 aweme JSON 缓存在 window.__ocClipperDyBridge，扩展经
 * chrome.scripting.executeScript(world:MAIN) 读取。不发请求、不改请求，
 * 签名完全由页面完成。
 *
 * 拦截策略（内容特征，非 URL/形状枚举）：抖音的端点形状穷举不过来——
 * 详情/列表/搜索 item/综合搜索/群聊消息各有一种嵌套，且会持续迁移。
 * 通用做法：静态资源外的响应先做廉价文本预判（含 "aweme_id" 字段名才
 * 可能携带视频数据），命中才 JSON.parse + 递归收集（utils/aweme-shapes）。
 * 覆盖任何已知/未知入口（搜索列表模态、群聊分享、未来新端点）。
 */
import {
	collectAwemesFromJson,
	extractJsonChunks,
	getAwemeId,
	mayContainAwemes,
} from "./utils/aweme-shapes";

(function () {
	const win = window as any;
	if (win.__ocClipperDyBridgeInstalled) return;
	win.__ocClipperDyBridgeInstalled = true;

	const MAX_ENTRIES = 60;
	const store = win.__ocClipperDyBridge ?? { byId: {} };
	win.__ocClipperDyBridge = store;

	const STATIC_ASSET_PATTERN =
		/\.(js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp4|m4s|ts|mpd|m3u8|wasm)(\?|$)/i;
	/** 静态资源/媒体分片不值得预判，其余响应都可能携带 aweme 数据。 */
	const isCandidateUrl = (url: unknown): boolean =>
		typeof url === "string" &&
		url !== "" &&
		!STATIC_ASSET_PATTERN.test(url.split("?")[0]);

	/** 数据完整度：同一视频可能既有完整对象、也有只带 id 的引用型小对象。 */
	const completeness = (aweme: any): number => {
		const video = aweme?.video;
		if (!video) return 0;
		let score = 0;
		if (Number(video.duration) > 0) score += 2;
		if (Array.isArray(video.play_addr?.url_list) && video.play_addr.url_list.length) {
			score += 4;
		}
		if (Array.isArray(video.playAddr) && video.playAddr.length) score += 4;
		return score;
	};

	const absorb = (json: any): void => {
		try {
			const items = collectAwemesFromJson(json);
			let added = false;
			for (const aweme of items) {
				const id = getAwemeId(aweme) as string;
				const existing = store.byId[id];
				if (existing) {
					// 引用型小对象不能覆盖已有的完整数据；同一份数据再次出现只刷新时间
					if (completeness(existing.aweme) >= completeness(aweme)) {
						existing.ts = Date.now();
						added = true;
						continue;
					}
				}
				store.byId[id] = {
					aweme,
					ts: Date.now(),
				};
				added = true;
			}
			if (added) {
				const ids = Object.keys(store.byId);
				if (ids.length > MAX_ENTRIES) {
					ids.sort((a, b) => store.byId[a].ts - store.byId[b].ts)
						.slice(0, ids.length - MAX_ENTRIES)
						.forEach((id) => delete store.byId[id]);
				}
			}
		} catch {
			// 页面数据格式异常时静默跳过
		}
	};

	const absorbText = (text: string): void => {
		try {
			if (!mayContainAwemes(text)) return;
			try {
				absorb(JSON.parse(text));
			} catch {
				// 整体 parse 失败 = 流式/分块响应（综合搜索 SSE：十六进制
				// 长度行 + JSON 块）——括号平衡扫描逐块解析吸收
				for (const chunk of extractJsonChunks(text)) {
					absorb(chunk);
				}
			}
		} catch {
			// 页面数据格式异常时静默跳过
		}
	};

	const origFetch = win.fetch?.bind(win);
	if (origFetch) {
		win.fetch = async (...args: any[]) => {
			const response = await origFetch(...args);
			try {
				const url =
					typeof args[0] === "string"
						? args[0]
						: (args[0]?.url as string | undefined) || "";
				if (isCandidateUrl(url)) {
					response
						.clone()
						.text()
						.then(absorbText)
						.catch(() => {});
				}
			} catch {
				// 拦截失败不影响页面原始行为
			}
			return response;
		};
	}

	const origOpen = XMLHttpRequest.prototype.open;
	const origSend = XMLHttpRequest.prototype.send;
	XMLHttpRequest.prototype.open = function (
		this: XMLHttpRequest & { __ocClipperUrl?: string },
		...args: any[]
	) {
		this.__ocClipperUrl = String(args[1] ?? "");
		return origOpen.apply(this, args as any);
	};
	XMLHttpRequest.prototype.send = function (
		this: XMLHttpRequest & { __ocClipperUrl?: string },
		...args: any[]
	) {
		const url = this.__ocClipperUrl || "";
		if (isCandidateUrl(url)) {
			this.addEventListener("load", () => {
				try {
					// responseType 为 json 时 responseText 不可读，直接取
					// 已解析的 response 对象；text/空时用 responseText 走
					// 廉价预判，避免无谓 parse
					if (this.responseType === "json") {
						absorb(this.response);
					} else if (!this.responseType || this.responseType === "text") {
						absorbText(this.responseText);
					}
				} catch {
					// 忽略
				}
			});
		}
		return origSend.apply(this, args as any);
	};
})();
