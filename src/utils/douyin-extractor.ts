import browser from "./browser-polyfill";
import { createLogger } from "./logger";
import {
	TRANSCRIBE_NEED_EVENT,
	type BilibiliTranscriptCue,
	buildBilibiliTranscriptMarkdown,
	splitTextIntoCues,
} from "./bilibili-extractor";
import { findAwemeById, mayContainAwemes } from "./aweme-shapes";
import {
	douyinAwemeCompleteness,
	isMusicUrlLike,
	isTrustedDouyinTranscript,
	normalizeDouyinAweme,
	type DouyinAudioKind,
	type DouyinMediaStream,
	type NormalizedDouyinAweme,
} from "./douyin-aweme";
import type { DouyinPageProbe } from "./douyin-page-probe";

const logger = createLogger("Douyin");

export { isMusicUrlLike, douyinAudioTrackLabel } from "./douyin-aweme";

/**
 * 抖音剪藏范围：仅在「正在观看单个视频」时启用。
 * 多视频陈列页（主页网格、搜索结果、精选网格）没有主剪藏对象（与 B 站首页
 * 不剪藏字幕同一语义）。
 */
export function isDouyinSiteUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname;
		return host === "www.douyin.com" || host.endsWith(".douyin.com");
	} catch {
		return false;
	}
}

export function isDouyinVideoUrl(url: string): boolean {
	try {
		const parsedUrl = new URL(url);
		if (
			parsedUrl.hostname !== "www.douyin.com" &&
			parsedUrl.hostname !== "www.iesdouyin.com"
		) {
			return false;
		}
		// 含 /share/video/{id} 分享短链形态（移动端落地/PC 直接打开）
		return /^\/(?:share\/)?video\/\d+/.test(parsedUrl.pathname);
	} catch {
		return false;
	}
}

/**
 * 沉浸式单列 feed 页（推荐流/关注流/精选）：用户停下来观看的视频即"正在观看"。
 * /jingxuan：未登录推荐流的重定向目标，同为沉浸式 feed。
 */
export function isDouyinFeedUrl(url: string): boolean {
	try {
		const parsedUrl = new URL(url);
		if (parsedUrl.hostname !== "www.douyin.com") return false;
		return (
			parsedUrl.pathname === "/" ||
			parsedUrl.pathname === "/follow" ||
			parsedUrl.pathname === "/discover" ||
			parsedUrl.pathname === "/jingxuan"
		);
	} catch {
		return false;
	}
}

/** UP 主主页（/user/{secUid}）。点击作品可能导航到 /video/{id}，也可能在页内模态播放。 */
export function isDouyinUserUrl(url: string): boolean {
	try {
		const parsedUrl = new URL(url);
		if (parsedUrl.hostname !== "www.douyin.com") return false;
		return /^\/user\//.test(parsedUrl.pathname);
	} catch {
		return false;
	}
}

/**
 * 页面上是否有占位较大的 video 元素（主页网格本身没有播放器；页内模态播放
 * 时会出现视口内的大 video）。
 */
export function hasPlayingDouyinVideo(doc: Document): boolean {
	return Array.from(doc.querySelectorAll("video")).some((element) => {
		const rect = (element as HTMLVideoElement).getBoundingClientRect?.();
		return !!rect && rect.width > 200 && rect.height > 100;
	});
}

export function parseDouyinUrl(url: string): { awemeId: string | null } {
	try {
		const match = new URL(url).pathname.match(
			/^\/(?:share\/)?video\/(\d+)/,
		);
		return { awemeId: match?.[1] || null };
	} catch {
		return { awemeId: null };
	}
}

/**
 * 同步版"正在观看单个视频"上下文（不发消息，可用在剪藏/浮层的首屏判定）：
 * 1) URL 路径 /video/{id}（含 /share/video/）
 * 2) URL 参数 modal_id / aweme_id / gid
 * 3) 页面链接的视口启发式（虚拟列表里带 /video/{id} 的锚点离视口中心最近者）
 * 三级都失败返回 null——完整判定见 resolveDouyinViewingContextDeep（会先问
 * 页面探针：真正在播的 video 属于哪个视频）。
 */
export function resolveDouyinViewingContext(doc: Document): {
	awemeId: string;
} | null {
	const fromPath = parseDouyinUrl(doc.URL).awemeId;
	if (fromPath) return { awemeId: fromPath };
	try {
		const params = new URL(doc.URL).searchParams;
		for (const key of ["modal_id", "aweme_id", "gid"]) {
			const value = params.get(key) || "";
			if (/^\d+$/.test(value)) return { awemeId: value };
		}
	} catch {
		// URL 解析失败走 DOM 判定
	}
	// 视口启发式定位：沉浸式 feed 页视频元素判定不可靠时仍需工作（历史
	// 行为），其余页面要求确有占位的 video 才认
	if (isDouyinFeedUrl(doc.URL) || hasPlayingDouyinVideo(doc)) {
		const heuristic = findCurrentFeedAwemeId(doc);
		if (heuristic) return { awemeId: heuristic };
	}
	return null;
}

/**
 * 页面"主位 video"的廉价签名（纯 DOM，不发消息）：沉浸式 feed 切换视频不改
 * URL，浮层与自动探测靠它感知"正在看的视频换了"。取可见面积最大的 video
 * 的源地址（MSE 每个源地址唯一）与时长。没有可见 video 返回空串。
 */
export function douyinActiveVideoSignature(doc: Document): string {
	const view = doc.defaultView as Window | null;
	const viewportWidth = view?.innerWidth || 0;
	const viewportHeight = view?.innerHeight || 0;
	let best: HTMLVideoElement | null = null;
	let bestVisible = 0;
	for (const element of Array.from(doc.querySelectorAll("video"))) {
		const video = element as HTMLVideoElement;
		const rect = video.getBoundingClientRect?.();
		if (!rect || rect.width < 2 || rect.height < 2) continue;
		const visibleWidth = viewportWidth
			? Math.max(0, Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0))
			: rect.width;
		const visibleHeight = viewportHeight
			? Math.max(0, Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0))
			: rect.height;
		const visible = visibleWidth * visibleHeight;
		if (visible > bestVisible) {
			bestVisible = visible;
			best = video;
		}
	}
	if (!best) return "";
	const source = best.currentSrc || best.src || "";
	const duration = Number.isFinite(best.duration) ? Math.round(best.duration * 1000) : 0;
	return `${source}|${duration}`;
}

/** 页面探针（background 在页面 MAIN world 执行后回传）。 */
async function fetchDouyinPageProbe(): Promise<DouyinPageProbe | null> {
	try {
		const resp = (await browser.runtime.sendMessage({
			action: "probeDouyinPage",
		})) as { success?: boolean; probe?: DouyinPageProbe } | undefined;
		return resp?.success && resp.probe ? resp.probe : null;
	} catch {
		return null;
	}
}

/**
 * 完整版"正在观看单个视频"判定，返回视频 id 与页面探针结果（供后续取数复用，
 * 避免重复探测）。判定顺序按可信度：
 * 1) URL 路径 /video/{id}——详情页，整页就是这一个视频
 * 2) 页面探针——实际占位最大的 video 元素所属的视频（播放器组件数据/时长
 *    指纹）。覆盖不改 URL 的沉浸式 feed、弹窗内滑动到相邻视频、群聊预览等
 * 3) URL 参数 modal_id 等（探针读不到组件数据时的后备）
 * 4) 链接视口启发式
 * 5) 桥里最近被页面请求的 aweme（非 feed 页且确有占位 video 时）——聊天
 *    卡片等不走标准链接的入口的最后兜底
 */
export async function resolveDouyinViewing(
	doc: Document,
): Promise<{ awemeId: string; probe: DouyinPageProbe | null } | null> {
	const fromPath = parseDouyinUrl(doc.URL).awemeId;
	if (fromPath) return { awemeId: fromPath, probe: await fetchDouyinPageProbe() };
	const probe = await fetchDouyinPageProbe();
	const active = probe?.videos?.[0];
	if (active?.awemeId) return { awemeId: active.awemeId, probe };
	const syncContext = resolveDouyinViewingContext(doc);
	if (syncContext) return { ...syncContext, probe };
	if (isDouyinFeedUrl(doc.URL) || !hasPlayingDouyinVideo(doc)) return null;
	try {
		const resp = await sendBackgroundMessage({
			action: "fetchDouyinBridgeData",
		});
		const aweme = resp?.aweme;
		const awemeId = aweme ? String(aweme.aweme_id || aweme.awemeId || "") : "";
		return /^\d+$/.test(awemeId) ? { awemeId, probe } : null;
	} catch {
		// 桥不可达（页面无桥或扩展通道异常）：维持 null，不劣化
		return null;
	}
}

export async function resolveDouyinViewingContextDeep(
	doc: Document,
): Promise<{ awemeId: string } | null> {
	const viewing = await resolveDouyinViewing(doc);
	return viewing ? { awemeId: viewing.awemeId } : null;
}

/**
 * 在内联数据（SSR）里探测 aweme。按「能找到带视频 id 的对象」探测：先看
 * 历史已知路径，给了 awemeId 时再按 id 递归定位（精选/弹窗的 app.videoDetail
 * 等新路径不必逐一枚举）。
 */
export function findAwemeInDouyinSsr(data: any, awemeId?: string): any | null {
	if (!data || typeof data !== "object") return null;
	if (awemeId) {
		const byId = findAwemeById(data, awemeId);
		if (byId) return byId;
	}
	const candidates: any[] = [];
	const app = data.app;
	if (app?.videoInfoRes?.item_list) {
		candidates.push(app.videoInfoRes.item_list[0]);
	}
	if (app?.videoDetail?.awemeId) candidates.push(app.videoDetail);
	const loaderData = data.loaderData;
	if (loaderData && typeof loaderData === "object") {
		for (const value of Object.values<any>(loaderData)) {
			const info = value?.videoInfoRes?.item_list?.[0];
			if (info) candidates.push(info);
			const pageData = value?.page?.videoInfoRes?.item_list?.[0];
			if (pageData) candidates.push(pageData);
		}
	}
	if (Array.isArray(data.item_list)) candidates.push(data.item_list[0]);
	if (data.aweme_detail) candidates.push(data.aweme_detail);
	return candidates.find((item) => item && item.aweme_id) || null;
}

/**
 * 直读页面内嵌数据 script（__UNIVERSAL_DATA_FOR_REHYDRATION__ /
 * RENDER_DATA）。RENDER_DATA 实测整体 URI 编码，且形态为驼峰
 * （app.videoDetail），归一在 normalizeDouyinAweme 里做。
 */
export function readDouyinSsrAweme(
	doc: Document,
	awemeId?: string,
): any | null {
	const known = [
		doc.querySelector<HTMLScriptElement>(
			"script#__UNIVERSAL_DATA_FOR_REHYDRATION__",
		),
		doc.querySelector<HTMLScriptElement>("script#RENDER_DATA"),
	];
	const extra = Array.from(
		doc.querySelectorAll<HTMLScriptElement>('script[type="application/json"]'),
	)
		.filter((script) => !known.includes(script))
		.slice(0, 4);
	for (const script of [...known, ...extra]) {
		const raw = script?.textContent;
		if (!raw) continue;
		let decoded: string | null = null;
		try {
			decoded = decodeURIComponent(raw);
		} catch {
			// 非法转义：按原文解析
		}
		for (const candidate of decoded && decoded !== raw ? [decoded, raw] : [raw]) {
			if (mayContainAwemes(candidate)) {
				try {
					const aweme = findAwemeInDouyinSsr(JSON.parse(candidate), awemeId);
					if (aweme) return aweme;
				} catch {
					// 尝试下一个数据源
				}
			}
		}
	}
	return null;
}

export interface DouyinCaptionTrack {
	url: string;
	lang: string;
}

export interface DouyinAwemeInfo {
	awemeId: string;
	title: string;
	description: string;
	author: string;
	createTimeSec: number;
	cover: string;
	durationMs: number;
	isImageAlbum: boolean;
	captions: DouyinCaptionTrack[];
	/** 音视频分离的独立音轨（视频成品音，体积小） */
	audioTracks: DouyinMediaStream[];
	/** 整段音视频流（muxed mp4，体积小→大） */
	videoStreams: DouyinMediaStream[];
	/** music.play_url：截短的原声或 BGM 曲目，不是视频的声音，仅作最后兜底 */
	musicUrl: string;
	musicSizeBytes: number;
	/** 视频自带的声音是否可得（独立音轨或整段流） */
	videoAudioAvailable: boolean;
}

/**
 * 抖音文案中的 #话题 半角井号转全角（＃）：Obsidian 会把正文 #xxx 识别为
 * 标签，图集/视频文案普遍带多个话题词，直接入库会污染 vault 标签体系。
 * 保留文本信息只转字形，不做删除。
 */
export function sanitizeDouyinHashtags(text: string): string {
	return text.replace(
		/(^|[\s(（【\[{>])#([\p{L}\p{N}_][\p{L}\p{N}_\-]*)/gu,
		"$1＃$2",
	);
}

/**
 * 把已归一的 aweme 数据整理成剪藏所需信息（纯函数，可单测）。
 * 字幕轨：video.cla_info.caption_infos（AI 字幕 WebVTT），兼容
 * video.subtitle_infos。
 */
export function toDouyinAwemeInfo(
	aweme: NormalizedDouyinAweme,
): DouyinAwemeInfo {
	const desc = sanitizeDouyinHashtags(aweme.desc.trim());
	return {
		awemeId: aweme.awemeId,
		title: desc.split(/\r?\n/)[0]?.trim() || desc,
		description: desc,
		author: aweme.author,
		createTimeSec: aweme.createTimeSec,
		cover: aweme.cover,
		durationMs: aweme.durationMs,
		isImageAlbum: aweme.isImageAlbum,
		captions: aweme.captions,
		audioTracks: aweme.audioTracks,
		videoStreams: aweme.videoStreams,
		musicUrl: aweme.musicUrl,
		musicSizeBytes: aweme.musicSizeBytes,
		videoAudioAvailable:
			aweme.audioTracks.length > 0 || aweme.videoStreams.length > 0,
	};
}

/** 任意字段形态的原始 aweme 对象 → 剪藏所需信息（先归一再整理）。 */
export function extractDouyinAwemeInfo(raw: any): DouyinAwemeInfo | null {
	const aweme = normalizeDouyinAweme(raw);
	return aweme ? toDouyinAwemeInfo(aweme) : null;
}

/** 选择中文字幕轨，无则取首轨。 */
export function selectDouyinCaptionTrack(
	tracks: DouyinCaptionTrack[],
): DouyinCaptionTrack | null {
	if (!tracks.length) return null;
	return (
		tracks.find((track) => /zh|cn|chi/i.test(track.lang)) || tracks[0]
	);
}

/**
 * 解析 WebVTT 字幕为 cue 列表（纯函数）。
 * 容忍头区 NOTE/STYLE 块、缺省小时段（MM:SS.mmm）、行内标签与时间戳。
 */
export function parseWebVttCues(
	text: string,
): Array<{ from: number; to: number; content: string }> {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const cues: Array<{ from: number; to: number; content: string }> = [];
	const timingPattern =
		/^(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{1,3})/;
	const parseStamp = (
		h: string | undefined,
		m: string,
		s: string,
		ms: string,
	): number =>
		(Number(h?.replace(":", "")) || 0) * 3600 +
		Number(m) * 60 +
		Number(s) +
		Number(ms.padEnd(3, "0")) / 1000;

	let index = 0;
	while (index < lines.length) {
		const line = lines[index];
		if (!timingPattern.test(line)) {
			index += 1;
			continue;
		}
		const match = line.match(timingPattern)!;
		const from = parseStamp(match[1], match[2], match[3], match[4]);
		const to = parseStamp(match[5], match[6], match[7], match[8]);
		index += 1;
		const textLines: string[] = [];
		while (index < lines.length && lines[index].trim() !== "") {
			textLines.push(lines[index]);
			index += 1;
		}
		const content = textLines
			.join(" ")
			.replace(/<\/?[^>]+>/g, "")
			.replace(/&amp;/g, "&")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&nbsp;/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		if (content && !/^[♪♫♩♬]+$/.test(content)) {
			cues.push({ from, to, content });
		}
	}
	return cues;
}

export interface DouyinStructuredContent {
	title: string;
	author: string;
	description: string;
	published: string;
	image: string;
	awemeId: string;
	/** 该视频的规范地址（/video/{id} 或 /note/{id}） */
	awemeUrl: string;
	durationSec: number;
	transcript: BilibiliTranscriptCue[];
	subtitleNotice: string;
	transcriptText: string;
	transcriptMarkdown: string;
	structuredHtml: string;
	wordCount: number;
}

/** AI 转写成品缓存的存储键。 */
export function douyinTranscriptCacheKey(awemeId: string): string {
	return `dyTranscript:${awemeId}`;
}

/** "需 AI 转写"标记前缀（剪藏确认无字幕后写入，浮层据此显隐）。 */
export const DOUYIN_TRANSCRIBE_NEED_PREFIX = "dyNeedsTranscribe:";

async function markDouyinTranscribeNeed(
	awemeId: string,
	needed: boolean,
): Promise<void> {
	if (!awemeId) return;
	const key = `${DOUYIN_TRANSCRIBE_NEED_PREFIX}${awemeId}`;
	try {
		if (needed) {
			await browser.storage.local.set({ [key]: Date.now() });
		} else {
			const existing = await browser.storage.local.get(key);
			if (
				!existing ||
				(existing as Record<string, unknown>)[key] === undefined
			) {
				return;
			}
			await browser.storage.local.remove(key);
		}
		window.dispatchEvent(new CustomEvent(TRANSCRIBE_NEED_EVENT));
	} catch {
		// 标记维护失败不影响剪藏主流程
	}
}

interface CachedDouyinTranscript {
	schemaVersion?: number;
	model: string;
	segments?: Array<{ startSec: number; durationSec: number; text: string }>;
	createdAt: number;
	/** 转写音轨来源（video=视频自带的声音 / music=音乐轨） */
	audioSource?: "music" | "video";
	/** 更细的来源（换轨重转时据此换源） */
	audioKind?: DouyinAudioKind;
}

async function readCachedDouyinTranscript(
	awemeId: string,
): Promise<CachedDouyinTranscript | null> {
	const key = douyinTranscriptCacheKey(awemeId);
	try {
		const bag = (await browser.storage.local.get(key)) as Record<
			string,
			CachedDouyinTranscript
		>;
		return bag?.[key] ?? null;
	} catch {
		return null;
	}
}

async function sendBackgroundMessage(
	message: Record<string, unknown>,
): Promise<any> {
	const response = (await browser.runtime.sendMessage(message)) as {
		success?: boolean;
		error?: string;
	};
	if (!response?.success) {
		throw new Error(response?.error || "background request failed");
	}
	return response;
}

/** 内联数据、页面探针（播放器组件数据）、桥、公开接口里取字段更全者。 */
async function resolveDouyinAweme(
	doc: Document,
	awemeId: string,
	probe: DouyinPageProbe | null,
): Promise<NormalizedDouyinAweme | null> {
	const found: NormalizedDouyinAweme[] = [];
	const consider = (raw: any) => {
		const normalized = normalizeDouyinAweme(raw);
		if (normalized && normalized.awemeId === awemeId) found.push(normalized);
	};
	consider(readDouyinSsrAweme(doc, awemeId));
	consider(probe?.videos?.find((video) => video.awemeId === awemeId)?.aweme);
	try {
		const resp = await sendBackgroundMessage({
			action: "fetchDouyinBridgeData",
			awemeId,
		});
		consider(resp?.aweme);
	} catch (error) {
		logger.warn("Bridge data unavailable", { error: String(error) });
	}
	const pick = (): NormalizedDouyinAweme | null =>
		found.reduce<NormalizedDouyinAweme | null>(
			(best, current) =>
				!best ||
				douyinAwemeCompleteness(current) > douyinAwemeCompleteness(best)
					? current
					: best,
			null,
		);
	// 已有数据但取不到视频声音（降级数据）时才问公开接口——它拿不到站内的
	// 独立音轨，但有整段流
	let best = pick();
	if (!best || (!best.isImageAlbum && !best.videoStreams.length && !best.audioTracks.length)) {
		try {
			const resp = await sendBackgroundMessage({
				action: "fetchDouyinFeedApi",
				awemeId,
			});
			consider(resp?.data?.aweme_detail);
			const list = Array.isArray(resp?.data?.aweme_list) ? resp.data.aweme_list : [];
			for (const item of list) consider(item);
		} catch (error) {
			logger.warn("Feed api fallback unavailable", {
				error: String(error),
			});
		}
		best = pick();
	}
	return best;
}

/**
 * 从 feed 页 DOM 找"当前正在观看"的 aweme id：候选 = 各 feed 条目自带的
 * `/video/{id}` 或 `?aweme_id=`/`?gid=` 链接，取视口中心最近者。无法判定时
 * 返回 null（上层退回陈列页兜底）。
 */
export function findCurrentFeedAwemeId(doc: Document): string | null {
	const view = doc.defaultView;
	const viewportWidth =
		(view as Window | null)?.innerWidth || globalThis.innerWidth || 1280;
	const viewportHeight =
		(view as Window | null)?.innerHeight || globalThis.innerHeight || 720;
	const candidates: Array<{ id: string; distance: number }> = [];
	for (const el of Array.from(doc.querySelectorAll("a[href]"))) {
		const href = el.getAttribute("href") || "";
		let id = "";
		const pathMatch = href.match(/^\/video\/(\d+)/);
		if (pathMatch) {
			id = pathMatch[1];
		} else {
			try {
				const parsed = new URL(href, "https://www.douyin.com");
				id =
					parsed.searchParams.get("aweme_id") ||
					parsed.searchParams.get("gid") ||
					"";
			} catch {
				continue;
			}
		}
		if (!/^\d+$/.test(id)) continue;
		const rect = (el as HTMLElement).getBoundingClientRect?.();
		if (rect) {
			if (rect.width === 0 && rect.height === 0) continue;
			const centerX = rect.left + rect.width / 2;
			const centerY = rect.top + rect.height / 2;
			if (
				centerY < 0 ||
				centerY > viewportHeight ||
				centerX < 0 ||
				centerX > viewportWidth
			) {
				continue;
			}
			candidates.push({
				id,
				distance: Math.hypot(
					centerX - viewportWidth / 2,
					centerY - viewportHeight / 2,
				),
			});
		} else {
			// 无布局信息（测试环境）：按 DOM 顺序末位近似
			candidates.push({ id, distance: Number.MAX_SAFE_INTEGER - 1 });
		}
	}
	if (!candidates.length) return null;
	candidates.sort((left, right) => left.distance - right.distance);
	return candidates[0].id;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function buildDouyinStructuredHtml(input: {
	description: string;
	transcript: BilibiliTranscriptCue[];
	subtitleNotice?: string;
}): string {
	const sections: string[] = ['<section class="douyin-structured-content">'];
	if (input.description.trim()) {
		sections.push('<section class="douyin-section douyin-description">');
		sections.push("<h2>简介</h2>");
		sections.push(`<p>${escapeHtml(input.description.trim())}</p>`);
		sections.push("</section>");
	}
	if (input.transcript.length) {
		sections.push('<section class="douyin-section douyin-transcript">');
		sections.push("<h2>字幕</h2>");
		sections.push("<ul>");
		input.transcript.forEach((cue) => {
			sections.push(
				`<li><span class="douyin-timestamp">${formatSeconds(
					cue.from,
				)}</span> <span class="douyin-transcript-text">${escapeHtml(
					cue.content,
				)}</span></li>`,
			);
		});
		sections.push("</ul>");
		sections.push("</section>");
	} else if (input.subtitleNotice) {
		sections.push('<section class="douyin-section douyin-subtitle-notice">');
		sections.push(
			`<p class="douyin-subtitle-missing">${escapeHtml(input.subtitleNotice)}</p>`,
		);
		sections.push("</section>");
	}
	sections.push("</section>");
	return sections.join("");
}

function formatSeconds(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const minutes = Math.floor(total / 60);
	const secs = total % 60;
	return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function readMetaContent(doc: Document, selector: string): string {
	const element = doc.querySelector(selector) as HTMLMetaElement | null;
	return element?.content?.trim() || "";
}

/** 提取失败时的最小兜底：只用 meta/DOM 数据，保证主体不混入 feed 流。 */
function buildDouyinFallbackContent(
	doc: Document,
	notice: string,
	options?: { keepMetaDescription?: boolean },
): DouyinStructuredContent {
	const title =
		readMetaContent(doc, 'meta[property="og:title"]') ||
		doc.title ||
		"";
	const description = options?.keepMetaDescription
		? readMetaContent(doc, 'meta[name="description"]') || ""
		: "";
	const image = readMetaContent(doc, 'meta[property="og:image"]') || "";
	return {
		title,
		author: "",
		description,
		published: "",
		image,
		awemeId: "",
		awemeUrl: "",
		durationSec: 0,
		transcript: [],
		subtitleNotice: notice,
		transcriptText: "",
		transcriptMarkdown: "",
		structuredHtml: buildDouyinStructuredHtml({
			description,
			transcript: [],
			subtitleNotice: notice,
		}),
		wordCount: description.split(/\s+/).filter(Boolean).length,
	};
}

/** 作废不可信的转写成品：清本地缓存，并让 background 清任务态（浮层回到"未转写"）。 */
async function invalidateDouyinTranscript(awemeId: string): Promise<void> {
	try {
		await browser.storage.local.remove(douyinTranscriptCacheKey(awemeId));
	} catch {
		// 删除失败不影响：下次仍会判为不可信
	}
	try {
		await browser.runtime.sendMessage({
			action: "clearTranscribeCache",
			targetKey: `dy:${awemeId}`,
		});
	} catch {
		// background 不可达：本地缓存已清，浮层轮询时自然回退
	}
}

/**
 * 从当前文档提取抖音结构化内容。页面判定不按入口分类（推荐 feed/搜索页
 * 内播放/主页模态/分享落地/详情页同构），统一走 resolveDouyinViewing 的
 * "正在观看单个视频"状态判定：解析到当前视频则完整提取（字幕轨 → 可信的
 * AI 转写成品 → 需转写标记），解析不到（陈列页/无播放态）给最小兜底指引。
 * 所有分支都返回非 null——抖音站内剪藏主体永不回退到 defuddle 全页解析。
 */
export async function extractDouyinStructuredContent(
	doc: Document,
): Promise<DouyinStructuredContent | null> {
	if (!isDouyinSiteUrl(doc.URL)) {
		return null;
	}

	const viewing = await resolveDouyinViewing(doc);
	if (!viewing) {
		return buildDouyinFallbackContent(
			doc,
			"当前页面没有正在播放的视频：请播放要剪藏的视频后再试（陈列页请先点开某个视频）",
		);
	}
	const awemeId = viewing.awemeId;

	const normalized = await resolveDouyinAweme(doc, awemeId, viewing.probe);
	if (!normalized) {
		logger.warn("No aweme data from any source", { awemeId });
		return buildDouyinFallbackContent(
			doc,
			"未获取到视频数据：抖音页面数据暂不可读（可能需要登录或稍后重试）",
			{ keepMetaDescription: true },
		);
	}
	const info = toDouyinAwemeInfo(normalized);
	if (!info || info.awemeId !== awemeId) {
		// 数据与目标不一致（归一失败）：视为读取失败
		logger.warn("Aweme data mismatch", {
			urlId: awemeId,
			dataId: info?.awemeId,
		});
		return buildDouyinFallbackContent(
			doc,
			"未获取到视频数据：页面数据与当前视频不一致，请稍后重试",
			{ keepMetaDescription: true },
		);
	}

	let transcript: BilibiliTranscriptCue[] = [];
	let subtitleNotice = "";
	let cachedHasFailures = false;
	if (info.isImageAlbum && !info.captions.length) {
		subtitleNotice = "该内容为图集（无视频音轨），不支持字幕剪藏";
	} else {
		const track = selectDouyinCaptionTrack(info.captions);
		if (track) {
			try {
				const resp = await sendBackgroundMessage({
					action: "fetchDouyinCaption",
					url: track.url,
				});
				const cues = parseWebVttCues(String(resp?.text || ""));
				transcript = cues
					.filter((cue) => cue.to > cue.from || cue.content)
					.map((cue) => ({
						from: cue.from,
						to: cue.to,
						content: cue.content,
					}));
			} catch (error) {
				logger.warn("Caption fetch failed", { error: String(error) });
			}
		}
		if (!transcript.length) {
			// 无字幕轨（或字幕轨拉取失败）：用视频自带音轨转出的 AI 成品
			const cached = await readCachedDouyinTranscript(awemeId);
			if (cached?.segments?.length && !isTrustedDouyinTranscript(cached)) {
				// music 轨转出的不是视频人声（截短的原声/BGM 歌词）：不当字幕用，
				// 清掉旧成品，浮层重新给出转写入口
				await invalidateDouyinTranscript(awemeId);
				subtitleNotice =
					"未获取到视频字幕：此前的 AI 转写来自音乐轨（不是视频的声音，内容可能不对），请点击「AI 转写字幕」重新转写后再剪藏";
			} else if (cached?.segments?.length) {
				transcript = cached.segments.flatMap((segment) =>
					splitTextIntoCues(
						segment.text,
						segment.startSec,
						segment.durationSec,
					),
				);
				cachedHasFailures = cached.segments.some((segment) =>
					segment.text.includes("转写失败"),
				);
				subtitleNotice = `以下内容由 AI 语音转写生成（模型 ${cached.model}，视频音轨），可能存在识别误差`;
			} else if (!track) {
				subtitleNotice =
					"未获取到字幕：该视频没有可用字幕轨，可尝试 AI 转写";
			} else {
				subtitleNotice = "未获取到字幕：字幕轨拉取失败，请稍后重试";
			}
		}
	}

	// 无字幕（或缓存为含失败占位的半成品）时置"需转写"标记，浮层按钮据此显示
	await markDouyinTranscribeNeed(
		awemeId,
		(transcript.length === 0 || cachedHasFailures) &&
			!info.isImageAlbum &&
			subtitleNotice !== "",
	);

	const transcriptText = transcript.map((cue) => cue.content).join("\n");
	const published = info.createTimeSec
		? new Date(info.createTimeSec * 1000).toISOString()
		: "";
	// 有真实字幕轨时 notice 为空；AI 转写/缺失原因保留（与 B 站 finalNotice 同语义）
	return {
		title: info.title || doc.title,
		author: info.author,
		description: info.description,
		published,
		image: info.cover,
		awemeId,
		// 该视频的规范地址：feed/弹窗等入口下页面 URL 不指向单个视频
		awemeUrl: `https://www.douyin.com/${
			info.isImageAlbum ? "note" : "video"
		}/${awemeId}`,
		durationSec: Math.round(info.durationMs / 1000),
		transcript,
		subtitleNotice,
		transcriptText,
		transcriptMarkdown: buildBilibiliTranscriptMarkdown(transcript, []),
		structuredHtml: buildDouyinStructuredHtml({
			description: info.description,
			transcript,
			subtitleNotice,
		}),
		wordCount: `${info.description}\n${transcriptText}`
			.trim()
			.split(/\s+/)
			.filter(Boolean).length,
	};
}

/** 无数据时的热词原料兜底：页面标题（og:title 优先）。 */
function fallbackPromptParts(doc: Document): string[] {
	const og = doc.querySelector('meta[property="og:title"]')?.getAttribute("content");
	const title = (og || doc.title || "").trim();
	return title ? [title.slice(0, 200)] : [];
}

/**
 * 网络层捕获的音轨地址（不含视频标识）：performance 资源表 + background 的
 * webRequest 记录，去重合并，新→旧。资源表默认仅 250 条、页面开久必被
 * 静态资源挤爆，所以网络层记录才是主力；两者都只是候选，归属要靠时长
 * 指纹校验（见 background 的候选遍历）。
 */
async function collectUnattributedAudioUrls(
	doc: Document,
	maxAgeMs: number,
): Promise<string[]> {
	const urls: string[] = [];
	const seen = new Set<string>();
	const push = (url: string) => {
		if (url && !seen.has(url)) {
			seen.add(url);
			urls.push(url);
		}
	};
	try {
		const resp = (await browser.runtime.sendMessage({
			action: "getMediaAudioTracks",
			maxAgeMs,
		})) as { success?: boolean; urls?: string[] } | undefined;
		for (const url of resp?.success ? resp.urls || [] : []) push(url);
	} catch {
		// background 不可达：只剩资源表
	}
	for (const url of collectDouyinActiveAudioUrls(doc)) push(url);
	return urls;
}

/** auto 且时长未知时，只信"正在播/刚在播"的网络层记录（防串到同 tab 前一个视频）。 */
export const AUTO_TRACK_MAX_AGE_MS = 3 * 60 * 1000;
/** 网络层音轨签名地址的保守有效期（有时长指纹校验归属，可以放宽窗口）。 */
export const TRACK_SIGNATURE_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * 从 performance 资源表抓播放器实际在用的 DASH 音频流 URL（兜底之一）。
 *
 * 抖音 PC 播放器走 MSE：video 元素是 blob:，背后的真实流请求（douyinvod
 * CDN）在资源表可见。音频轨的实测形态：路径含 media-audio-（如
 * media-audio-und-mp4a）；详情页播放器另有 mime_type=audio_mp4 参数形态。
 * GET 音频轨 URL 返回完整 fMP4 音轨。
 *
 * 注意 resource timing buffer 默认仅 250 条：页面开得久会被静态资源挤爆
 * （实测弹窗场景 perfCount 恰为 250 且无任何 douyinvod 条目），所以本函数
 * 只是候选来源之一。
 */
export function collectDouyinActiveAudioUrls(doc: Document): string[] {
	const perf = (doc.defaultView as Window | null)?.performance;
	const entries = perf?.getEntriesByType?.("resource") as
		| Array<{ name: string; startTime: number }>
		| undefined;
	if (!entries?.length) return [];
	const audioEntries = entries
		.filter((entry) => {
			const url = entry.name || "";
			// douyinvod CDN + 音频轨特征：路径 media-audio-* 或参数
			// mime_type=audio_mp4；视频轨是 media-video-*
			if (!/douyinvod\.com/.test(url)) return false;
			return (
				/\/media-audio-/.test(url) ||
				/[?&]mime_type=audio_mp4([&#]|$)/i.test(url)
			);
		})
		.sort((left, right) => right.startTime - left.startTime);
	const urls: string[] = [];
	for (const entry of audioEntries) {
		if (!urls.includes(entry.name)) urls.push(entry.name);
	}
	return urls;
}

/** 同上，只取最新一条（兼容旧调用方）。 */
export function collectDouyinActiveAudioUrl(doc: Document): string | null {
	return collectDouyinActiveAudioUrls(doc)[0] ?? null;
}

export type { DouyinAudioKind };

export interface DouyinAudioCandidate {
	/** dash=独立音轨 / stream=整段音视频流 / music=音乐轨 */
	kind: DouyinAudioKind;
	/** 成品标注用：video=视频自带的声音 / music=音乐轨 */
	audioSource: "music" | "video";
	/** 同一文件的多个地址，依次尝试 */
	urls: string[];
	audioMime: string;
	audioExt: string;
	sizeBytes: number;
	/** 地址不含视频标识（网络层捕获）：需按时长指纹校验归属 */
	verifyDuration: boolean;
}

export interface DouyinAudioPlan {
	awemeId: string;
	/** 预期时长（秒），0 = 未知；音轨归属校验与时长限制的依据 */
	durationSec: number;
	promptParts: string[];
	/** 按优先级排好的候选源 */
	sources: DouyinAudioCandidate[];
	// ── 兼容字段（首个候选）：旧调用方只认单一地址 ──
	audioUrl: string;
	audioMime: string;
	audioExt: string;
	sizeBytes: number;
	audioSource: "music" | "video";
	/** 视频自带的声音是否可得（图集或彻底无数据时为 false） */
	videoTrackAvailable: boolean;
}

/** 候选源的 MIME：独立音轨是 AAC/fMP4；整段流是 mp4 容器；音乐轨是 mp3。 */
function makeCandidate(
	kind: DouyinAudioKind,
	urls: string[],
	sizeBytes: number,
	verifyDuration = false,
): DouyinAudioCandidate | null {
	const usable = urls.filter((url) => /^https?:\/\//i.test(url));
	if (!usable.length) return null;
	const isMusic = kind === "music";
	return {
		kind,
		audioSource: isMusic ? "music" : "video",
		urls: usable,
		audioMime: isMusic ? "audio/mpeg" : kind === "dash" ? "audio/mp4" : "video/mp4",
		audioExt: isMusic ? "mp3" : kind === "dash" ? "m4a" : "mp4",
		sizeBytes: sizeBytes || 0,
		verifyDuration,
	};
}

/**
 * 响应 background 的转写元数据请求：当前视频的候选音源与热词原料。
 *
 * 候选顺序即"视频内容"的可信度顺序（真实视频）：
 * 1. 数据自带的独立音轨——播放器实际播放的成品音，归属由数据确定
 * 2. 网络层捕获的音轨——数据读不到时的数据无关来源，按时长指纹校验归属
 * 3. 整段音视频流——数据自带，含成品音，体积大
 * 4. music 轨——截短的原声或 BGM，转出来可能不是视频人声，最后兜底
 * video 偏好（换轨重转）= 跳过上次用过的那类源，换下一类重来。
 */
export async function collectDouyinAwemeAudio(
	doc: Document,
	awemeId: string,
	options?: {
		audioSource?: "auto" | "video";
		excludeKind?: DouyinAudioKind;
	},
): Promise<DouyinAudioPlan | null> {
	const probe = await fetchDouyinPageProbe();
	const normalized = await resolveDouyinAweme(doc, awemeId, probe);
	const info = normalized ? toDouyinAwemeInfo(normalized) : null;
	const activeVideo =
		probe?.videos?.find((video) => video.awemeId === awemeId) ?? null;
	const durationSec = info?.durationMs
		? info.durationMs / 1000
		: activeVideo?.durationSec ?? 0;
	const promptParts = info
		? [info.title, info.author, info.description.slice(0, 200)]
		: fallbackPromptParts(doc);
	const excluded = new Set<DouyinAudioKind>(
		options?.excludeKind ? [options.excludeKind] : [],
	);
	const sources: DouyinAudioCandidate[] = [];

	if (info?.isImageAlbum) {
		// 图集没有视频音轨：只有配乐（剪藏侧会提示不支持字幕）
		const music = makeCandidate("music", [info.musicUrl], info.musicSizeBytes);
		if (music) sources.push(music);
	} else {
		for (const track of info?.audioTracks ?? []) {
			const candidate = makeCandidate("dash", track.urls, track.sizeBytes);
			if (candidate) sources.push(candidate);
		}
		// 预期时长未知时收窄窗口：无法校验归属，只信"正在播"的记录
		const networkUrls = await collectUnattributedAudioUrls(
			doc,
			durationSec > 0 ? TRACK_SIGNATURE_TTL_MS : AUTO_TRACK_MAX_AGE_MS,
		);
		for (const url of networkUrls) {
			const candidate = makeCandidate("dash", [url], 0, true);
			if (candidate) sources.push(candidate);
		}
		for (const stream of info?.videoStreams ?? []) {
			const candidate = makeCandidate("stream", stream.urls, stream.sizeBytes);
			if (candidate) sources.push(candidate);
		}
		// 渐进式播放（非 MSE）：video 元素上就是可直接取用的整段地址
		const direct = makeCandidate(
			"stream",
			[activeVideo?.currentSrc || ""],
			0,
		);
		if (direct && !sources.some((s) => s.urls[0] === direct.urls[0])) {
			sources.push(direct);
		}
		const music = makeCandidate(
			"music",
			[info?.musicUrl || ""],
			info?.musicSizeBytes || 0,
		);
		if (music) sources.push(music);
	}
	const usable = sources.filter((source) => !excluded.has(source.kind));
	if (!usable.length) return null;
	const first = usable[0];
	return {
		awemeId,
		durationSec,
		promptParts,
		sources: usable,
		audioUrl: first.urls[0],
		audioMime: first.audioMime,
		audioExt: first.audioExt,
		sizeBytes: first.sizeBytes,
		audioSource: first.audioSource,
		videoTrackAvailable: usable.some((source) => source.audioSource === "video"),
	};
}
