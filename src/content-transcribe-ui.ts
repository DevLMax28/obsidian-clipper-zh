import browser from "./utils/browser-polyfill";
import { getMessage } from "./utils/i18n";
import {
	TRANSCRIBE_NEED_EVENT,
	TRANSCRIBE_NEED_PREFIX,
	isBilibiliVideoUrl,
	parseBilibiliUrl,
} from "./utils/bilibili-extractor";
import {
	DOUYIN_TRANSCRIBE_NEED_PREFIX,
	douyinActiveVideoSignature,
	douyinAudioTrackLabel,
	isDouyinSiteUrl,
	resolveDouyinViewingContextDeep,
} from "./utils/douyin-extractor";
import { createLogger } from "./utils/logger";

const logger = createLogger("TranscribeUi");

const PANEL_ID = "obsidian-clipper-transcribe-panel";
const POLL_INTERVAL_MS = 3000;

type PanelTarget =
	| { platform: "bilibili"; bvid: string; page: number; targetKey: string }
	| { platform: "douyin"; awemeId: string; targetKey: string };

/** 已完成提示的会话级关闭记录（页面刷新前不再打扰；重转入口见徽标操作） */
const dismissedDone = new Set<string>();

/**
 * 视频页右下角浮层：AI 转写入口与进度（shadow DOM 隔离）。
 * B 站与抖音共用；仅对"剪藏时确认无字幕"的视频显示（读 extractor 写入的
 * 标记），有字幕轨或已有转写的视频不显示。
 * 抖音侧不按入口页分类：任意站内页（feed/搜索/主页模态/分享落地/详情）由
 * resolveDouyinViewing 统一判定"正在观看单个视频"。
 * 已完成态为小徽标：可换轨重转、可关闭提示；不再常驻大块面板。
 */
export function initTranscribeUi(): void {
	if (!isPanelSupportedUrl(location.href)) return;
	const mount = () => {
		void renderPanel();
	};
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", mount, { once: true });
	} else {
		mount();
	}
	// 剪藏刚确认"无字幕"（标记变化）：无需刷新页面，浮层立即重挂
	window.addEventListener(TRANSCRIBE_NEED_EVENT, mount);
	// 切换视频：URL 变化（弹窗/详情）或主位 video 变化（沉浸式 feed
	// 切视频不改 URL）时重挂
	let lastHref = location.href;
	let lastVideoSignature = douyinActiveVideoSignature(document);
	setInterval(() => {
		const hrefChanged = location.href !== lastHref;
		const signature = douyinActiveVideoSignature(document);
		const videoChanged = signature !== lastVideoSignature && signature !== "";
		if (!hrefChanged && !videoChanged) return;
		lastHref = location.href;
		lastVideoSignature = signature;
		if (isPanelSupportedUrl(location.href)) {
			mount();
		}
	}, 1500);
}

function isPanelSupportedUrl(url: string): boolean {
	return isBilibiliVideoUrl(url) || isDouyinSiteUrl(url);
}

async function resolvePanelTarget(): Promise<PanelTarget | null> {
	if (isBilibiliVideoUrl(location.href)) {
		const parsed = parseBilibiliUrl(location.href);
		if (!parsed.bvid) return null;
		// cid 在浮层侧未知：状态查询按 bvid 前缀匹配（见 getTranscribeTaskStatus）
		return {
			platform: "bilibili",
			bvid: parsed.bvid,
			page: parsed.page,
			targetKey: parsed.bvid,
		};
	}
	if (isDouyinSiteUrl(location.href)) {
		// 通用"正在观看单个视频"判定：页面探针（在播 video 所属视频）→
		// URL 路径/参数 → 链接启发式 → 桥最近条目
		const context = await resolveDouyinViewingContextDeep(document);
		if (!context) return null;
		return {
			platform: "douyin",
			awemeId: context.awemeId,
			targetKey: `dy:${context.awemeId}`,
		};
	}
	return null;
}

async function fetchStatus(targetKey: string): Promise<any> {
	try {
		const resp = (await browser.runtime.sendMessage({
			action: "getTranscribeStatus",
			targetKey,
		})) as any;
		if (!resp?.success) return null;
		return resp.status ? resp : null;
	} catch {
		return null;
	}
}

/** 是否存在"剪藏时确认无字幕"的标记（B 站按 bvid 前缀，抖音按 awemeId）。 */
async function hasTranscribeNeed(target: PanelTarget): Promise<boolean> {
	try {
		const all = (await browser.storage.local.get(null)) as Record<
			string,
			unknown
		>;
		const prefix =
			target.platform === "bilibili"
				? `${TRANSCRIBE_NEED_PREFIX}${target.bvid}:`
				: `${DOUYIN_TRANSCRIBE_NEED_PREFIX}${target.awemeId}`;
		return Object.keys(all).some((key) => key.startsWith(prefix));
	} catch {
		return false;
	}
}

async function clearTranscribeCache(targetKey: string): Promise<void> {
	try {
		await browser.runtime.sendMessage({
			action: "clearTranscribeCache",
			targetKey,
		});
	} catch {
		// 清理失败不阻断重转（新结果会覆盖旧缓存）
	}
}

async function renderPanel(): Promise<void> {
	document.getElementById(PANEL_ID)?.remove();
	const target = await resolvePanelTarget();
	if (!target) return;

	// 有运行中任务或已完成的转写 → 显示（进度/完成态）
	let state = await fetchStatus(target.targetKey);
	if (!state) {
		// 无任务：仅对剪藏时确认无字幕的视频显示入口
		const needed = await hasTranscribeNeed(target);
		if (!needed) {
			logger.info("Panel hidden: subtitles available or not clipped yet");
			return;
		}
	} else if (
		state.status === "done" &&
		dismissedDone.has(target.targetKey)
	) {
		logger.info("Panel hidden: done notice dismissed this session");
		return;
	}

	const host = document.createElement("div");
	host.id = PANEL_ID;
	const shadow = host.attachShadow({ mode: "closed" });
	const style = document.createElement("style");
	style.textContent = `
		.box{position:fixed;right:20px;bottom:140px;z-index:2147483646;background:#1e1e1e;color:#eee;
			border-radius:10px;padding:10px 14px;font:13px/1.5 system-ui,sans-serif;
			box-shadow:0 4px 16px rgba(0,0,0,.35);max-width:280px;display:flex;gap:6px;align-items:center}
		.box .msg{flex:1}
		button{background:#7c5cff;color:#fff;border:0;border-radius:6px;padding:4px 10px;
			cursor:pointer;font-size:12px}
		button:hover{background:#8d73ff}
		button.ghost{background:transparent;color:#aaa;border:1px solid #555}
		button.ghost:hover{color:#ddd;border-color:#888}
		.done{color:#7ada7a}
		.error{color:#ff8f8f}
	`;
	const box = document.createElement("div");
	box.className = "box";
	shadow.append(style, box);

	const messageSpan = () => {
		const span = document.createElement("span");
		span.className = "msg";
		box.appendChild(span);
		return span;
	};

	const render = (currentState: any) => {
		box.innerHTML = "";
		box.classList.remove("done", "error");
		if (currentState?.status === "done") {
			box.classList.add("done");
			const msg = messageSpan();
			// 轨来源标注（抖音）：视频音轨 / 音乐轨
			const track =
				target.platform === "douyin"
					? douyinAudioTrackLabel(currentState.audioSource)
					: "";
			msg.textContent = getMessage("transcribePanelDone") + track;
			// 换轨重转：跳过上次用的那类源，换下一类重来（上次是音乐轨时
			// 必然能换到视频音轨；已是视频音轨时在独立音轨与整段流之间互换）
			const redo = document.createElement("button");
			redo.textContent = getMessage("transcribePanelRedo");
			redo.title = getMessage("transcribePanelRedoHint");
			redo.addEventListener("click", () => {
				void clearTranscribeCache(target.targetKey).then(() => {
					start({ switchAudio: true, excludeKind: currentState.audioKind });
				});
			});
			const dismiss = document.createElement("button");
			dismiss.className = "ghost";
			dismiss.textContent = "✕";
			dismiss.title = getMessage("transcribePanelDismiss");
			dismiss.addEventListener("click", () => {
				dismissedDone.add(target.targetKey);
				host.remove();
			});
			box.append(redo, dismiss);
			return;
		}
		if (currentState?.status === "failed") {
			box.classList.add("error");
			const msg = messageSpan();
			msg.textContent = getMessage("transcribePanelFailed");
			const retry = document.createElement("button");
			retry.textContent = "↻";
			retry.title = getMessage("transcribePanelButton");
			retry.addEventListener("click", () => start());
			box.appendChild(retry);
			return;
		}
		if (currentState?.status === "running") {
			// init 期间（计划未就绪）显示"启动中"，避免 0/0 的怪异进度
			const msg = messageSpan();
			msg.textContent = currentState.starting
				? getMessage("transcribePanelStarting")
				: getMessage("transcribePanelRunning", [
						String(currentState.completedChunks ?? 0),
						String(currentState.totalChunks ?? 0),
					]);
			setTimeout(() => {
				void poll();
			}, POLL_INTERVAL_MS);
			return;
		}
		const btn = document.createElement("button");
		btn.textContent = getMessage("transcribePanelButton");
		btn.addEventListener("click", () => start());
		box.appendChild(btn);
	};

	const poll = async () => {
		state = await fetchStatus(target.targetKey);
		render(state);
	};

	const start = (options?: {
		switchAudio?: boolean;
		excludeKind?: "dash" | "stream" | "music";
	}) => {
		// 点击后立即进入"启动中"态：init 阶段（取流/建计划）可能数秒，
		// 此前显示"…"且状态未就绪会被误渲染回按钮，看起来像点击无效闪烁
		render({ status: "running", starting: true });
		const message =
			target.platform === "douyin"
				? {
						action: "startDouyinTranscribe",
						awemeId: target.awemeId,
						audioSource: options?.switchAudio ? "video" : "auto",
						excludeKind: options?.excludeKind,
					}
				: {
						action: "startBilibiliTranscribe",
						bvid: target.bvid,
						aid: 0,
						cid: 0,
						page: target.page,
						durationSec: 0,
					};
		void browser.runtime
			.sendMessage(message)
			.then(async (resp: any) => {
				if (resp?.success === false) {
					// 后台前置校验失败（如 key 未配置）：浮层直接展示原因
					box.classList.add("error");
					box.textContent = resp.error || "转写启动失败";
					return;
				}
				await poll();
			})
			.catch(async (error: unknown) => {
				box.classList.add("error");
				box.textContent = String((error as Error)?.message || error);
			});
	};

	render(state);
	document.documentElement.appendChild(host);
	logger.info("Panel mounted", { target });
}
