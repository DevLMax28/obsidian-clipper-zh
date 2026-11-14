import browser from "./browser-polyfill";
import { createLogger } from "./logger";
import {
	TRANSCRIBE_NEED_EVENT,
	type BilibiliTranscriptCue,
	buildBilibiliTranscriptMarkdown,
	splitTextIntoCues,
} from "./bilibili-extractor";

const logger = createLogger("Douyin");

/**
 * 抖音剪藏范围：仅在「正在观看单个视频」时启用（/video/{awemeId}）。
 * 首页 feed、搜索页、用户主页陈列、图集 note 页一律不纳入——多视频陈列页
 * 没有明确的主剪藏对象（与 B 站首页不剪藏字幕同一语义）。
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
 * 沉浸式单列 feed 页（推荐流/关注流/精选）：用户停下来观看的视频即"正在观看"，
 * 剪藏应提取当前视频。与陈列页（用户主页/收藏/搜索的多视频网格）区分。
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
 * 页面上是否有正在播放的大尺寸 video 元素（主页网格本身没有播放器；
 * 页内模态播放时会出现视口内的大 video）。用于判断 /user 页是否处于
 * "正在观看某个视频"状态。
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
 * 通用"正在观看单个视频"上下文：不按入口页分类（推荐/关注/精选 feed、搜索
 * 结果页内播放、UP 主主页模态、分享链接落地、/video 详情页……这些场景的
 * 共性都是"单个视频占据界面且页内播放"），而是按状态判定：
 * 1) URL 路径 /video/{id}（含 /share/video/）
 * 2) URL 参数 modal_id / aweme_id / gid（搜索、精选、主页的页内模态都会带）
 * 3) 页面存在正在播放的大尺寸 video → 视口启发式定位当前条目
 * 三级都失败 = 陈列页（无播放态），返回 null 交由上层给指引。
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
	// 视口启发式定位：沉浸式 feed 页（推荐/关注/精选）视频元素判定不可靠
	// 时仍需工作（历史行为），其余页面（搜索网格/主页陈列）要求确有正在
	// 播放的大 video 才认（陈列页的多视频网格不能当"正在观看"）。
	if (isDouyinFeedUrl(doc.URL) || hasPlayingDouyinVideo(doc)) {
		const heuristic = findCurrentFeedAwemeId(doc);
		if (heuristic) return { awemeId: heuristic };
	}
	return null;
}

/**
 * resolveDouyinViewingContext 的异步加深版（第 4 级兜底）：单视频播放态
 * 但页面没有 /video/{id} 锚链接时（群聊/消息列表里点开的视频预览、聊天
 * 卡片不走标准链接），取桥里**最近被页面自身请求**的 aweme——打开预览
 * 时页面会请求该视频的详情接口，桥按时间序可锁定。仅在非 feed 页且大
 * video 确在播放时启用（feed 页链接启发式足够且桥批量吸收无法分辨单个）。
 */
export async function resolveDouyinViewingContextDeep(
	doc: Document,
): Promise<{ awemeId: string } | null> {
	const syncContext = resolveDouyinViewingContext(doc);
	if (syncContext) return syncContext;
	if (isDouyinFeedUrl(doc.URL) || !hasPlayingDouyinVideo(doc)) return null;
	try {
		const resp = await sendBackgroundMessage({
			action: "fetchDouyinBridgeData",
		});
		const aweme = resp?.aweme;
		const awemeId = aweme ? String(aweme.aweme_id || "") : "";
		return /^\d+$/.test(awemeId) ? { awemeId } : null;
	} catch {
		// 桥不可达（页面无桥或扩展通道异常）：维持 null，不劣化
		return null;
	}
}

/**
 * 在 SSR 数据（__UNIVERSAL_DATA_FOR_REHYDRATION__）中探测 aweme 详情。
 * 抖音历史版本路径有变体，按「能找到带 aweme_id 的对象」逐个探测。
 */
export function findAwemeInDouyinSsr(data: any): any | null {
	if (!data || typeof data !== "object") return null;
	const candidates: any[] = [];
	const app = data.app;
	if (app?.videoInfoRes?.item_list) {
		candidates.push(app.videoInfoRes.item_list[0]);
	}
	const loaderData = data.loaderData;
	if (loaderData && typeof loaderData === "object") {
		for (const value of Object.values<any>(loaderData)) {
			const info = value?.videoInfoRes?.item_list?.[0];
			if (info) candidates.push(info);
			if (value?.videoInfoRes?.item_list?.[0]) {
				// 已覆盖
			}
			const pageData = value?.page?.videoInfoRes?.item_list?.[0];
			if (pageData) candidates.push(pageData);
		}
	}
	if (Array.isArray(data.item_list)) candidates.push(data.item_list[0]);
	if (data.aweme_detail) candidates.push(data.aweme_detail);
	return candidates.find((item) => item && item.aweme_id) || null;
}

/** 直读页面内嵌数据 script（__UNIVERSAL_DATA_FOR_REHYDRATION__ /
 * RENDER_DATA）。实测现行视频页两者都不含 aweme（数据靠 detail XHR），
 * 仅作历史/灰度形态的兜底探测。 */
export function readDouyinSsrAweme(doc: Document): any | null {
	const raws: Array<string | null | undefined> = [
		doc.querySelector("script#__UNIVERSAL_DATA_FOR_REHYDRATION__")
			?.textContent,
	];
	const renderRaw = doc.querySelector("script#RENDER_DATA")?.textContent;
	if (renderRaw) {
		try {
			raws.push(decodeURIComponent(renderRaw));
		} catch {
			raws.push(renderRaw);
		}
	}
	for (const raw of raws) {
		if (!raw) continue;
		try {
			const aweme = findAwemeInDouyinSsr(JSON.parse(raw));
			if (aweme) return aweme;
		} catch {
			// 尝试下一个数据源
		}
	}
	return null;
}

export interface DouyinCaptionTrack {
	url: string;
	lang: string;
}

/** 抖音音轨选择：auto=原声(music)优先（默认，体积小）；video=视频混合轨
 * 优先（含人声+配乐的最终成品音，music 为纯 BGM 曲目时换轨重转用）。 */
export type DouyinAudioSourcePreference = "auto" | "video";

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
	audioUrl: string;
	audioMime: string;
	audioExt: string;
	audioSizeBytes: number;
	/** 实际选中的音轨来源，重转时据此切换 */
	audioSource: "music" | "video";
	/** play_addr 是否为真视频混合流（false=降级数据塞了 mp3 / 图集无视频轨） */
	videoTrackAvailable: boolean;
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

function firstUrl(urlList: any): string {
	if (!Array.isArray(urlList)) return "";
	for (const item of urlList) {
		if (typeof item === "string" && item.startsWith("http")) return item;
	}
	return "";
}

/**
 * 把抖音 aweme JSON 归一为剪藏所需信息（纯函数，可单测）。
 * 字幕轨：video.cla_info.caption_infos（AI 字幕 WebVTT），兼容
 * video.subtitle_infos；音频：music.play_url（原声）优先，回退 play_addr。
 */
/**
 * 甄别 URL 是否为音乐轨（而非视频混合流）。实测综合搜索等降级数据把
 * music 的 mp3 塞进 play_addr.url_list（ies-music 域名 / .mp3 扩展），
 * 把它当视频轨会"换轨重转换汤不换药"——转出的还是同一条 BGM。
 */
export function isMusicUrlLike(url: string): boolean {
	return /ies-music|\.mp3(\?|$)/i.test(url);
}

/**
 * 从 performance 资源表抓播放器实际在用的 DASH 音频流 URL（兜底之一）。
 *
 * 抖音 PC 播放器走 MSE：video 元素是 blob:，背后的真实流请求（douyinvod
 * CDN）在资源表可见。音频轨的实测形态：路径含 media-audio-（如
 * media-audio-und-mp4a），mime_type 参数为 video_mp4 而非 audio_mp4——
 * 详情页播放器另有 mime_type=audio_mp4 参数形态，两种都匹配。这条 URL
 * 是"页面真实播放中的音轨"（人声+BGM 混合，从视频流分离的 AAC），GET
 * 返回完整 fMP4 音轨。
 *
 * 注意 resource timing buffer 默认仅 250 条：页面开得久会被静态资源挤爆
 * （实测群聊弹窗场景 perfCount 恰为 250 且无任何 douyinvod 条目），所以
 * 本函数只是兜底链的一环——抓不到时再走 background 的 webRequest 网络
 * 层记录（collectDouyinAwemeAudio 内衔接）。
 */
export function collectDouyinActiveAudioUrl(doc: Document): string | null {
	const perf = (doc.defaultView as Window | null)?.performance;
	const entries = perf?.getEntriesByType?.("resource") as
		| Array<{ name: string; startTime: number }>
		| undefined;
	if (!entries?.length) return null;
	let best: { url: string; startTime: number } | null = null;
	for (const entry of entries) {
		const url = entry.name || "";
		// douyinvod CDN + 音频轨特征：路径 media-audio-*（弹窗/feed 播放器）
		// 或 mime_type=audio_mp4 参数（详情页播放器）；视频轨是 media-video-*
		if (!/douyinvod\.com/.test(url)) continue;
		const isAudioTrack =
			/\/media-audio-/.test(url) ||
			/[?&]mime_type=audio_mp4([&#]|$)/i.test(url);
		if (!isAudioTrack) continue;
		if (!best || entry.startTime > best.startTime) {
			best = { url, startTime: entry.startTime };
		}
	}
	return best?.url ?? null;
}

/**
 * 向 background 查询本 tab 网络层最近捕获的音频轨 URL（webRequest 观察，
 * 不受页面 performance buffer 溢出影响）。content script 专用。
 * maxAgeMs：只接受该窗口内的记录——网络层 URL 不含 aweme_id，靠"记录
 * 新鲜度"保证它属于当前正在播放的视频（错轨比报错更糟）。
 */
async function fetchActiveAudioTrackFromBackground(
	maxAgeMs: number,
): Promise<string | null> {
	try {
		const resp = (await browser.runtime.sendMessage({
			action: "getActiveMediaAudioTrack",
			maxAgeMs,
		})) as { success?: boolean; url?: string | null } | undefined;
		return resp?.success ? resp.url ?? null : null;
	} catch {
		return null;
	}
}

/** 换轨接受的网络层记录窗口：用户明确动作，容忍"刚播过"的记录。 */
export const VIDEO_TRACK_MAX_AGE_MS = 10 * 60 * 1000;
/** auto 兜底的窗口：自动流程更保守，只信"正在播/刚在播"。 */
export const AUTO_TRACK_MAX_AGE_MS = 3 * 60 * 1000;

/** 无接口数据时的热词原料兜底：页面标题（og:title 优先）。 */
function fallbackPromptParts(doc: Document): string[] {
	const og = doc.querySelector('meta[property="og:title"]')?.getAttribute("content");
	const title = (og || doc.title || "").trim();
	return title ? [title.slice(0, 200)] : [];
}

export function extractDouyinAwemeInfo(
	aweme: any,
	options?: { audioSource?: DouyinAudioSourcePreference },
): DouyinAwemeInfo | null {
	if (!aweme || !aweme.aweme_id) return null;
	const video = aweme.video || {};
	const desc = sanitizeDouyinHashtags(String(aweme.desc || "").trim());
	const musicUrl = firstUrl(aweme.music?.play_url?.url_list);
	const rawPlayUrl =
		firstUrl(video.play_addr?.url_list) ||
		firstUrl(video.download_addr?.url_list);
	// 降级数据甄别：play_addr 里塞 mp3 的不算视频流，与 music 轨同源
	const playUrl = rawPlayUrl && !isMusicUrlLike(rawPlayUrl) ? rawPlayUrl : "";
	const hasVideoTrack = Boolean(playUrl);
	// auto：原声轨（music）优先——体积小；video：混合轨优先（music 为纯
	// BGM 曲目时换轨重转）。无真视频流时两者都落到 music 轨。
	const useMusic =
		options?.audioSource === "video" ? !playUrl : Boolean(musicUrl);

	const captions: DouyinCaptionTrack[] = [];
	const captionInfos = video.cla_info?.caption_infos;
	if (Array.isArray(captionInfos)) {
		for (const info of captionInfos) {
			const url = String(info?.caption_url || info?.url || "");
			if (!url) continue;
			captions.push({ url, lang: String(info?.lang ?? "") });
		}
	}
	const subtitleInfos = video.subtitle_infos;
	if (Array.isArray(subtitleInfos)) {
		for (const info of subtitleInfos) {
			const url = String(info?.url || "");
			if (!url || captions.some((c) => c.url === url)) continue;
			captions.push({
				url,
				lang: String(info?.language_code ?? info?.lang ?? ""),
			});
		}
	}

	return {
		awemeId: String(aweme.aweme_id),
		title: desc.split(/\r?\n/)[0]?.trim() || desc,
		description: desc,
		author: String(aweme.author?.nickname || ""),
		createTimeSec: Number(aweme.create_time) || 0,
		cover:
			firstUrl(video.origin_cover?.url_list) ||
			firstUrl(video.cover?.url_list),
		durationMs: Number(video.duration) || 0,
		// 图集只以 images 数组判定：SSR 数据常缺 play_addr（真实地址由水合
		// XHR 补齐），据 !playUrl 判图集会把普通长视频误判成图集（历史 bug）
		// 图集判定：images 数组 + duration=0 双条件（实测登录态搜索数据
		// 图集 duration=0/images≥1，真视频 duration>0/images=0；单看 images
		// 会把降级数据里偶带的封面图误判成图集）
		isImageAlbum:
			Array.isArray(aweme.images) &&
			aweme.images.length > 0 &&
			!Number(video.duration),
		captions,
		audioUrl: useMusic ? musicUrl : playUrl,
		audioMime: useMusic ? "audio/mpeg" : "audio/mp4",
		audioExt: useMusic ? "mp3" : "m4a",
		audioSizeBytes:
			Number(
				useMusic
					? aweme.music?.play_url?.size
					: video.play_addr?.data_size,
			) || 0,
		audioSource: useMusic ? "music" : "video",
		videoTrackAvailable: hasVideoTrack,
	};
}

/** 评估 aweme 数据完整度（SSR 与桥数据合并时取更全者）。 */
function awemeCompleteness(aweme: any): number {
	if (!aweme) return -1;
	let score = 0;
	if (firstUrl(aweme?.music?.play_url?.url_list)) score += 2;
	if (firstUrl(aweme?.video?.play_addr?.url_list)) score += 2;
	if (
		Array.isArray(aweme?.video?.cla_info?.caption_infos) &&
		aweme.video.cla_info.caption_infos.length
	)
		score += 1;
	if (Number(aweme?.video?.duration) > 0) score += 1;
	return score;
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
	/** 转写音轨来源（换轨重转的透明化标注） */
	audioSource?: "music" | "video";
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

/**
 * 解析当前 aweme 数据：SSR（直达导航）与页面 XHR 拦截桥（SPA 导航/水合）
 * 并取，同一 aweme 时取字段更全者（SSR 常缺 play_addr，桥在 document_start
 * 注册后才有水合数据）；两者皆无时移动端 feed 接口兜底。
 */
async function resolveDouyinAweme(
	doc: Document,
	awemeId?: string,
): Promise<any | null> {
	const ssr = readDouyinSsrAweme(doc);
	const ssrMatched =
		ssr && (!awemeId || String(ssr.aweme_id) === awemeId) ? ssr : null;
	let bridge = null;
	try {
		const resp = await sendBackgroundMessage({
			action: "fetchDouyinBridgeData",
			awemeId,
		});
		bridge = resp?.aweme ?? null;
	} catch (error) {
		logger.warn("Bridge data unavailable", { error: String(error) });
	}
	const bridgeMatched =
		bridge && (!awemeId || String(bridge.aweme_id) === awemeId)
			? bridge
			: null;
	if (ssrMatched && bridgeMatched) {
		return awemeCompleteness(bridgeMatched) > awemeCompleteness(ssrMatched)
			? bridgeMatched
			: ssrMatched;
	}
	if (bridgeMatched) return bridgeMatched;
	if (ssrMatched) return ssrMatched;
	try {
		const resp = await sendBackgroundMessage({
			action: "fetchDouyinFeedApi",
			awemeId: awemeId || "",
		});
		const aweme = resp?.data?.aweme_list?.[0] ?? resp?.data?.aweme_detail;
		if (aweme && (!awemeId || String(aweme.aweme_id) === awemeId)) {
			return aweme;
		}
	} catch (error) {
		logger.warn("Feed api fallback unavailable", {
			error: String(error),
		});
	}
	return null;
}

/**
 * 从 feed 页 DOM 找"当前正在观看"的 aweme id：候选 = 各 feed 条目自带的
 * `/video/{id}` 或 `?aweme_id=`/`?gid=` 链接（虚拟列表中同时存在前后条目），
 * 取视口中心最近者。无法判定时返回 null（上层退回陈列页兜底）。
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

/**
 * 从当前文档提取抖音结构化内容。页面判定不按入口分类（推荐 feed/搜索页
 * 内播放/主页模态/分享落地/详情页同构），统一走 resolveDouyinViewingContext
 * 的"正在观看单个视频"状态判定：解析到当前视频则完整提取（字幕轨 → AI
 * 转写缓存 → 需转写标记），解析不到（陈列页/无播放态）给最小兜底指引。
 * 所有分支都返回非 null——抖音站内剪藏主体永不回退到 defuddle 全页解析。
 */
export async function extractDouyinStructuredContent(
	doc: Document,
): Promise<DouyinStructuredContent | null> {
	if (!isDouyinSiteUrl(doc.URL)) {
		return null;
	}

	const context = await resolveDouyinViewingContextDeep(doc);
	if (!context) {
		return buildDouyinFallbackContent(
			doc,
			"当前页面没有正在播放的视频：请播放要剪藏的视频后再试（陈列页请先点开某个视频）",
		);
	}
	const awemeId = context.awemeId;
	if (!awemeId) {
		return buildDouyinFallbackContent(
			doc,
			"未获取到视频数据：抖音页面数据暂不可读（可能需要登录或稍后重试）",
			{ keepMetaDescription: true },
		);
	}

	const aweme = await resolveDouyinAweme(doc, awemeId);
	if (!aweme) {
		logger.warn("No aweme data from any source", { awemeId });
		return buildDouyinFallbackContent(
			doc,
			"未获取到视频数据：抖音页面数据暂不可读（可能需要登录或稍后重试）",
			{ keepMetaDescription: true },
		);
	}
	const info = extractDouyinAwemeInfo(aweme);
	if (!info || info.awemeId !== awemeId) {
		// 数据与 URL 不一致（桥数据串台）：视为读取失败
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
			// 无字幕轨（或字幕轨拉取失败）：回退 AI 转写缓存
			const cached = await readCachedDouyinTranscript(awemeId);
			if (cached?.segments?.length) {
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
				subtitleNotice = `以下内容由 AI 语音转写生成（模型 ${cached.model}，${
					cached.audioSource === "video" ? "视频混合轨" : "原声轨"
				}），可能存在识别误差`;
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

/**
 * 响应 background 的转写元数据请求：当前视频的音频地址与热词原料。
 * audioSource="auto"：原声轨（music.play_url）优先——体积小且通常含完整人声；
 * ="video"：混合轨优先——music 为纯 BGM 曲目时（转写出歌词而非人声）换轨重转。
 */
export async function collectDouyinAwemeAudio(
	doc: Document,
	awemeId: string,
	options?: { audioSource?: DouyinAudioSourcePreference },
): Promise<{
	awemeId: string;
	audioUrl: string;
	audioMime: string;
	audioExt: string;
	sizeBytes: number;
	durationSec: number;
	promptParts: string[];
	audioSource: "music" | "video";
	/** 无真视频流时换轨重转不可用（图集或搜索降级数据），引擎据此提示 */
	videoTrackAvailable: boolean;
} | null> {
	const aweme = await resolveDouyinAweme(doc, awemeId);
	const info = aweme
		? extractDouyinAwemeInfo(aweme, { audioSource: options?.audioSource })
		: null;
	// === 播放器活跃音轨（数据无关的兜底源） ===
	// 抓播放器实际在用的 DASH 音频轨（douyinvod media-audio-*，GET 返回
	// 完整 fMP4，人声+BGM 混合）。两级：performance 资源表（buffer 250 条
	// 会被挤爆）→ background webRequest 网络层（播放过就一定有）。
	// 关键：不依赖接口数据——群聊分享等入口在页面重开后没有任何数据接口
	// （aweme 数据只存在于群聊消息响应里），换轨必须在此路径也可用。
	const grabActiveAudioTrack = async (): Promise<string | null> => {
		let activeUrl = collectDouyinActiveAudioUrl(doc);
		if (!activeUrl) {
			activeUrl = await fetchActiveAudioTrackFromBackground(
				options?.audioSource === "video"
					? VIDEO_TRACK_MAX_AGE_MS
					: AUTO_TRACK_MAX_AGE_MS,
			);
		}
		return activeUrl;
	};
	const activeAudioResult = (audioUrl: string, durationSec: number, promptParts: string[]) => ({
		awemeId,
		audioUrl,
		audioMime: "audio/mp4",
		audioExt: "m4a",
		sizeBytes: 0,
		durationSec,
		promptParts,
		audioSource: "video" as const,
		videoTrackAvailable: true,
	});

	if (options?.audioSource === "video") {
		// 数据有真视频流（详情页 detail 接口）时优先用（URL 稳定含 size）
		if (info?.videoTrackAvailable) {
			return {
				awemeId: info.awemeId,
				audioUrl: info.audioUrl,
				audioMime: info.audioMime,
				audioExt: info.audioExt,
				sizeBytes: info.audioSizeBytes,
				durationSec: info.durationMs / 1000,
				promptParts: [info.title, info.author, info.description.slice(0, 200)],
				audioSource: info.audioSource,
				videoTrackAvailable: info.videoTrackAvailable,
			};
		}
		// 无数据/降级数据（info 为 null 或 play_addr 是 mp3）：图集已知时
		// 不换轨（没有视频音轨）；否则抓活跃音轨——全部失手返回 null 让
		// 上层明确报错，而非静默回落 BGM 造成换轨成功假象
		if (info?.isImageAlbum) return null;
		const activeUrl = await grabActiveAudioTrack();
		if (activeUrl) {
			return activeAudioResult(
				activeUrl,
				info ? info.durationMs / 1000 : 0,
				info
					? [info.title, info.author, info.description.slice(0, 200)]
					: fallbackPromptParts(doc),
			);
		}
		return null;
	}

	// auto：原声轨（music）优先。无任何接口数据时（群聊分享页面重开）
	// 兜底活跃音轨——比直接失败好：视频正在播就能转出正确内容，且音轨
	// 来源透明标注为"视频混合轨"
	if (!info) {
		const activeUrl = await grabActiveAudioTrack();
		if (activeUrl) {
			return activeAudioResult(activeUrl, 0, fallbackPromptParts(doc));
		}
		return null;
	}
	return {
		awemeId: info.awemeId,
		audioUrl: info.audioUrl,
		audioMime: info.audioMime,
		audioExt: info.audioExt,
		sizeBytes: info.audioSizeBytes,
		durationSec: info.durationMs / 1000,
		promptParts: [info.title, info.author, info.description.slice(0, 200)],
		audioSource: info.audioSource,
		videoTrackAvailable: info.videoTrackAvailable,
	};
}
