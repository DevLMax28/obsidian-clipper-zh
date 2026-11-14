/**
 * 网络层活跃音轨观察器（换轨重转的终极兜底数据源）。
 *
 * 抖音 PC 播放器（feed/弹窗/详情页均同内核）走 MSE：video 元素是 blob:，
 * 真实流是 douyinvod CDN 的 DASH 请求——视频轨路径含 media-video-*，音频轨
 * 路径含 media-audio-*（实测 media-audio-und-mp4a，mime_type 参数为
 * video_mp4 而非 audio_mp4）。GET 音频轨 URL 返回完整 fMP4 音轨（实测
 * 183s/1.1MB），直接喂 ASR。
 *
 * 为什么不用页面 performance 资源表兜底：resource timing buffer 默认
 * 250 条，页面开得久必被静态资源挤爆（实测诗词视频弹窗场景 perfCount
 * 恰为 250 且无任何 douyinvod 条目）——webRequest 在网络层观察，不受
 * 页面 JS 环境影响，"能播就能抓"对所有入口（群聊/搜索/精选/feed）成立。
 *
 * MV3 service worker 会休眠：记录同步写入 storage.session（浏览器会话内
 * 持久），唤醒后从会话存储恢复。
 */

/** 音频轨 URL 判定：域名 + 路径特征（主）/旧参数形态（兼容详情页播放器）。 */
const DOUYIN_AUDIO_TRACK_RE =
	/^https?:\/\/[^/]*douyinvod\.com\/[^?#]*\/media-audio-/i;
const DOUYIN_AUDIO_TRACK_LEGACY_PARAM_RE = /[?&]mime_type=audio_mp4([&#]|$)/i;

/** douyinvod 签名 URL 的保守有效期（超龄记录不再返回）。 */
export const ACTIVE_AUDIO_TRACK_TTL_MS = 4 * 60 * 60 * 1000;

/** 每 tab 保留的最近音轨条数（多视频 tab 取最新即当前播放）。 */
const MAX_TRACKS_PER_TAB = 8;

const STORAGE_KEY = "mediaAudioTracks";

interface AudioTrackEntry {
	url: string;
	ts: number;
}

const tracksByTab = new Map<number, AudioTrackEntry[]>();
let initialized = false;

function isDouyinAudioTrackUrl(url: string): boolean {
	return (
		DOUYIN_AUDIO_TRACK_RE.test(url) ||
		(/douyinvod\.com/.test(url) && DOUYIN_AUDIO_TRACK_LEGACY_PARAM_RE.test(url))
	);
}

async function persistTracks(): Promise<void> {
	try {
		const area = (globalThis as any).browser?.storage?.session;
		if (!area) return;
		await area.set({ [STORAGE_KEY]: JSON.stringify([...tracksByTab]) });
	} catch {
		// 会话存储不可用（老 Firefox/Safari）：内存 Map 仍可用，播放期间 SW 不休眠
	}
}

async function restoreTracks(): Promise<void> {
	if (tracksByTab.size > 0) return;
	try {
		const area = (globalThis as any).browser?.storage?.session;
		if (!area) return;
		const stored = await area.get(STORAGE_KEY);
		const raw = stored?.[STORAGE_KEY];
		if (typeof raw !== "string") return;
		const parsed = JSON.parse(raw) as [number, AudioTrackEntry[]][];
		if (!Array.isArray(parsed)) return;
		tracksByTab.clear();
		for (const [tabId, list] of parsed) {
			if (Number.isFinite(tabId) && Array.isArray(list)) {
				tracksByTab.set(tabId, list.filter((e) => e && typeof e.url === "string"));
			}
		}
	} catch {
		// 损坏的会话数据：当没有历史记录处理
	}
}

/** 注册网络层观察器（幂等，background 启动时调用一次）。 */
export function initMediaAudioWatch(): void {
	if (initialized) return;
	initialized = true;
	const webRequest = (globalThis as any).browser?.webRequest;
	if (!webRequest?.onBeforeRequest) return;
	webRequest.onBeforeRequest.addListener(
		(details: { url?: string; tabId?: number }) => {
			const url = details.url || "";
			if (details.tabId == null || details.tabId < 0) return;
			if (!isDouyinAudioTrackUrl(url)) return;
			const tabId = details.tabId;
			let list = tracksByTab.get(tabId);
			if (!list) {
				list = [];
				tracksByTab.set(tabId, list);
			}
			const last = list[list.length - 1];
			if (last && last.url === url) {
				last.ts = Date.now(); // MSE 分段 Range 复用同一 URL：仅刷新时间
				return;
			}
			list.push({ url, ts: Date.now() });
			if (list.length > MAX_TRACKS_PER_TAB) list.splice(0, list.length - MAX_TRACKS_PER_TAB);
			void persistTracks();
		},
		{ urls: ["*://*.douyinvod.com/*"] },
	);
	const tabs = (globalThis as any).browser?.tabs;
	tabs?.onRemoved?.addListener?.((tabId: number) => {
		if (tracksByTab.delete(tabId)) void persistTracks();
	});
}

/** 查询指定 tab 最近捕获的音频轨 URL（无记录/超龄返回 null）。
 * maxAgeMs：可选的新鲜度窗口（默认签名时效 4h）——调用方为防错轨
 * （URL 不含 aweme_id，记录可能属于同 tab 前一个视频）会传更短的窗口。 */
export async function getActiveAudioTrackUrl(
	tabId: number,
	maxAgeMs: number = ACTIVE_AUDIO_TRACK_TTL_MS,
): Promise<string | null> {
	await restoreTracks();
	const list = tracksByTab.get(tabId);
	if (!list?.length) return null;
	const now = Date.now();
	for (let i = list.length - 1; i >= 0; i--) {
		const entry = list[i];
		if (now - entry.ts <= maxAgeMs) return entry.url;
	}
	return null;
}

/** 测试辅助：重置模块级状态（监听器由各自用例的 mock 承载）。 */
export function __resetMediaAudioWatchForTest(): void {
	tracksByTab.clear();
	initialized = false;
}
