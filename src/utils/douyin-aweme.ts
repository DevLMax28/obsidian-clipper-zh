/**
 * 抖音 aweme 数据归一（纯函数）：把两种字段形态归成同一结构，并把"视频的
 * 声音"拆成可按优先级尝试的候选流。
 *
 * 为什么必须归一：同一时刻页面上并存两种形态——
 * - 接口形态（snake_case，页面自身 XHR 的响应，经桥收集）：
 *   aweme_id / video.play_addr.url_list / video.bit_rate_audio[].audio_meta.url_list
 * - PC 站内形态（camelCase，播放器组件 props 与精选/详情页内联数据）：
 *   awemeId / video.playAddr[].src / video.bitRateAudioList[].urlList[].src
 * 旧实现只认前者，精选弹窗这类"数据就在页面里却读不到"的入口因此全链落空。
 *
 * 三类音频来源（关键：music 轨不是视频的声音）：
 * - audioTracks：音视频分离的独立音轨——播放器实际播放的成品音（人声+配乐），
 *   体积小（约 50kbps），归属由数据本身确定。
 * - videoStreams：整段音视频流（muxed mp4），同样含成品音，体积大。
 * - music：music.play_url。可能是截短的原声（实测 182 秒视频只给 82 秒）、
 *   也可能就是一条 BGM 曲目——转出来是歌词而非视频人声，只能当最后兜底。
 */
export interface DouyinMediaStream {
	/** 同一文件的多个地址（CDN 主备 / 接口中转），按给出顺序尝试 */
	urls: string[];
	sizeBytes: number;
}

export interface DouyinCaptionTrackRef {
	url: string;
	lang: string;
}

export interface NormalizedDouyinAweme {
	awemeId: string;
	desc: string;
	createTimeSec: number;
	author: string;
	durationMs: number;
	isImageAlbum: boolean;
	/** 音视频分离的独立音轨，体积小→大 */
	audioTracks: DouyinMediaStream[];
	/** 整段音视频流（muxed mp4），体积小→大 */
	videoStreams: DouyinMediaStream[];
	musicUrl: string;
	musicSizeBytes: number;
	captions: DouyinCaptionTrackRef[];
	cover: string;
}

/**
 * 甄别 URL 是否为音乐轨（而非视频声音）。实测综合搜索等降级数据把
 * music 的 mp3 塞进 play_addr.url_list（ies-music 域名 / .mp3 扩展），
 * 把它当视频流会"换轨重转换汤不换药"——转出的还是同一条 BGM。
 */
export function isMusicUrlLike(url: string): boolean {
	return /ies-music|\.mp3(\?|$)/i.test(url);
}

/** DASH 纯视频轨（不含声音），不能当音频源。 */
const VIDEO_ONLY_DASH_RE = /\/media-video-/i;

function isHttpUrl(value: unknown): value is string {
	return typeof value === "string" && /^https?:\/\//i.test(value);
}

/** 从任意形态的地址容器里收集 http(s) 地址：字符串 / [{src}] / {main_url,…} / 数组。 */
function collectUrls(value: unknown, depth = 0): string[] {
	if (value == null) return [];
	if (typeof value === "string") return isHttpUrl(value) ? [value] : [];
	if (depth > 3) return [];
	if (Array.isArray(value)) {
		return value.flatMap((item) => collectUrls(item, depth + 1));
	}
	if (typeof value === "object") {
		return Object.values(value).flatMap((item) => collectUrls(item, depth + 1));
	}
	return [];
}

function toArray(value: unknown): any[] {
	if (Array.isArray(value)) return value;
	return value && typeof value === "object" ? [value] : [];
}

/** 过滤掉音乐轨与纯视频轨，去重保序。 */
function keepMediaUrls(urls: string[]): string[] {
	const out: string[] = [];
	for (const url of urls) {
		if (!isHttpUrl(url)) continue;
		if (isMusicUrlLike(url) || VIDEO_ONLY_DASH_RE.test(url)) continue;
		if (!out.includes(url)) out.push(url);
	}
	return out;
}

function collectAudioStreams(video: any): {
	audioTracks: DouyinMediaStream[];
	videoStreams: DouyinMediaStream[];
} {
	const audioTracks: DouyinMediaStream[] = [];
	const videoStreams: DouyinMediaStream[] = [];

	// ── 独立音轨 ──
	// 接口形态：bit_rate_audio[].audio_meta.url_list{main_url,backup_url,fallback_url}
	// 站内形态：bitRateAudioList[].urlList[{src}]
	for (const node of [
		...toArray(video.bit_rate_audio),
		...toArray(video.bitRateAudioList),
	]) {
		const meta = node?.audio_meta ?? node;
		const mediaType = meta?.media_type ?? meta?.mediaType;
		if (mediaType && String(mediaType) !== "audio") continue;
		const urls = keepMediaUrls([
			...collectUrls(meta?.url_list),
			...collectUrls(meta?.urlList),
			...collectUrls(node?.url_list),
			...collectUrls(node?.urlList),
			...collectUrls(node?.play_addr?.url_list),
		]);
		if (!urls.length) continue;
		audioTracks.push({
			urls,
			sizeBytes:
				Number(
					meta?.size ?? node?.play_addr?.data_size ?? node?.size,
				) || 0,
		});
	}

	// ── 整段音视频流 ──
	const pushStream = (urlSource: unknown, size: unknown) => {
		const urls = keepMediaUrls(collectUrls(urlSource));
		if (urls.length) {
			videoStreams.push({ urls, sizeBytes: Number(size) || 0 });
		}
	};
	pushStream(video.play_addr?.url_list, video.play_addr?.data_size);
	pushStream(video.playAddr, video.playAddrSize ?? video.dataSize);
	pushStream(video.play_addr_h264?.url_list, video.play_addr_h264?.data_size);
	pushStream(video.play_addr_lowbr?.url_list, video.play_addr_lowbr?.data_size);
	pushStream(video.playAddrH265, video.playAddrH265Size);
	// 多档位列表：format=dash 的条目是纯视频轨，只有 mp4 档才是音视频合一
	for (const gear of toArray(video.bit_rate)) {
		if (gear?.format === "dash") continue;
		pushStream(gear?.play_addr?.url_list, gear?.play_addr?.data_size);
	}
	for (const gear of toArray(video.bitRateList)) {
		if (gear?.format === "dash" || gear?.videoFormat === "dash") continue;
		pushStream(gear?.playAddr, gear?.dataSize);
	}
	// 带水印的下载地址：只在没有任何播放流时才用
	if (!videoStreams.length) {
		pushStream(video.download_addr?.url_list, video.download_addr?.data_size);
	}

	return {
		audioTracks: sortStreams(dedupeStreams(audioTracks)),
		videoStreams: sortStreams(dedupeStreams(videoStreams)),
	};
}

function dedupeStreams(streams: DouyinMediaStream[]): DouyinMediaStream[] {
	const seen = new Set<string>();
	return streams.filter((stream) => {
		const key = stream.urls[0];
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** 体积小→大（未知体积排在已知体积之后：下载成本不可控，让位的稳妥）。 */
function sortStreams(streams: DouyinMediaStream[]): DouyinMediaStream[] {
	return streams
		.map((stream, index) => ({ stream, index }))
		.sort((left, right) => {
			const l = left.stream.sizeBytes || Number.MAX_SAFE_INTEGER;
			const r = right.stream.sizeBytes || Number.MAX_SAFE_INTEGER;
			return l - r || left.index - right.index;
		})
		.map((item) => item.stream);
}

function collectCaptions(video: any): DouyinCaptionTrackRef[] {
	const captions: DouyinCaptionTrackRef[] = [];
	const captionInfos =
		video.cla_info?.caption_infos ?? video.claInfo?.captionInfos;
	if (Array.isArray(captionInfos)) {
		for (const info of captionInfos) {
			const url = String(info?.caption_url || info?.url || "");
			if (url) captions.push({ url, lang: String(info?.lang ?? "") });
		}
	}
	const subtitleInfos = video.subtitle_infos ?? video.subtitleInfos;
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
	return captions;
}

/** 把任意形态的 aweme 对象归一；不是 aweme 或缺 id 返回 null。 */
export function normalizeDouyinAweme(raw: any): NormalizedDouyinAweme | null {
	// 这里不校验 id 位数：入参已是确定的 aweme 对象（收集阶段的严格校验见
	// aweme-shapes），只做形态归一
	const rawId: unknown = raw?.aweme_id ?? raw?.awemeId;
	if (rawId == null || rawId === "") return null;
	const awemeId = String(rawId);
	const video = raw.video || {};
	const { audioTracks, videoStreams } = collectAudioStreams(video);
	const images = Array.isArray(raw.images) ? raw.images : [];
	const durationMs = Number(video.duration) || 0;
	const awemeType = Number(raw.aweme_type ?? raw.awemeType) || 0;
	return {
		awemeId,
		desc: String(raw.desc || ""),
		createTimeSec: Number(raw.create_time ?? raw.createTime) || 0,
		author: String(raw.author?.nickname ?? raw.authorInfo?.nickname ?? ""),
		durationMs,
		// 图集：images 非空且无视频时长；aweme_type=68（图集）时即使数据
		// 偶带时长也按图集处理。真视频的降级数据可能夹带封面图，故不能
		// 只看 images
		isImageAlbum:
			images.length > 0 && (durationMs <= 0 || awemeType === 68),
		audioTracks,
		videoStreams,
		musicUrl:
			collectUrls(raw.music?.play_url?.url_list)[0] ||
			collectUrls(raw.music?.playUrl?.urlList)[0] ||
			"",
		musicSizeBytes: Number(raw.music?.play_url?.size) || 0,
		captions: collectCaptions(video),
		cover:
			collectUrls(video.origin_cover?.url_list)[0] ||
			collectUrls(video.cover?.url_list)[0] ||
			collectUrls(video.originCoverUrlList)[0] ||
			collectUrls(video.coverUrlList)[0] ||
			"",
	};
}

/** 数据对"取到视频声音"的完整度（多来源并存时取更全者）。 */
export function douyinAwemeCompleteness(aweme: NormalizedDouyinAweme): number {
	let score = 0;
	if (aweme.audioTracks.length) score += 8;
	if (aweme.videoStreams.length) score += 4;
	if (aweme.captions.length) score += 2;
	if (aweme.durationMs > 0) score += 1;
	if (aweme.musicUrl) score += 1;
	return score;
}

/** 候选源类别：dash=独立音轨 / stream=整段音视频流 / music=音乐轨 */
export type DouyinAudioKind = "dash" | "stream" | "music";

/** 成品标注用的来源：video=视频自带的声音 / music=音乐轨 */
export type DouyinAudioSource = "music" | "video";

/**
 * 成品缓存结构版本：v3 起视频自带音轨优先。v2 及更早的成品一律是 music
 * 优先策略的产物，对真实视频不可信（见 isTrustedDouyinTranscript）。
 */
export const DOUYIN_TRANSCRIPT_SCHEMA_VERSION = 3;

/**
 * 已有转写成品能否当"视频的字幕"使用：只有明确来自视频自带音轨的才可信。
 * 旧版（无 audioSource 字段）与 music 轨成品都不采信——实测 music 轨是
 * 截短的原声或 BGM 曲目，转出来是歌词而不是视频人声。
 */
export function isTrustedDouyinTranscript(cached: unknown): boolean {
	return (
		!!cached &&
		typeof cached === "object" &&
		(cached as { audioSource?: unknown }).audioSource === "video"
	);
}

/** 完成提示/通知/剪藏说明里的音轨来源标注。 */
export function douyinAudioTrackLabel(audioSource?: string | null): string {
	return audioSource === "video" ? "（视频音轨）" : "（音乐轨）";
}
