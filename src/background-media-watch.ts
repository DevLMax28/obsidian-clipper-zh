/**
 * 网络层活跃音轨观察器（数据读不到时的数据无关音源）。
 *
 * 抖音 PC 播放器（feed/弹窗/详情页均同内核）走 MSE：video 元素是 blob:，
 * 真实流是 douyinvod CDN 的 DASH 请求——视频轨路径含 media-video-*，音频轨
 * 路径含 media-audio-*（实测 media-audio-und-mp4a，mime_type 参数为
 * video_mp4 而非 audio_mp4）。GET 音频轨 URL 返回完整 fMP4 音轨，直接喂 ASR。
 *
 * 为什么只当"候选"：网络层地址不含视频标识，而且同 tab 的播放器会预加载
 * 相邻视频的音轨（实测打开弹窗即同时请求当前与下一个视频的音轨）。所以
 * 这里只负责记录，归属由调用方按时长指纹校验——不能假设"最新一条就是
 * 当前视频"。
 *
 * 为什么不用页面 performance 资源表：resource timing buffer 默认 250 条，
 * 页面开得久必被静态资源挤爆（实测弹窗场景 perfCount 恰为 250 且无任何
 * douyinvod 条目）——webRequest 在网络层观察，不受页面 JS 环境影响。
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

/** 每 tab 保留的最近音轨条数（预加载会让同一时刻出现多条不同音轨）。 */
const MAX_TRACKS_PER_TAB = 24;

const STORAGE_KEY = "mediaAudioTracks";

export interface AudioTrackEntry {
	url: string;
	ts: number;
	/** 记录序号：同一毫秒内的多条记录靠它定先后（时间戳会撞） */
	seq: number;
}

const tracksByTab = new Map<number, AudioTrackEntry[]>();
let initialized = false;
let lastSeq = 0;

const nextSeq = (): number => {
	lastSeq += 1;
	return lastSeq;
};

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
		let maxSeq = 0;
		for (const [tabId, list] of parsed) {
			if (Number.isFinite(tabId) && Array.isArray(list)) {
				tracksByTab.set(
					tabId,
					list.filter((e) => e && typeof e.url === "string"),
				);
				for (const entry of list) {
					if (Number.isFinite(entry?.seq) && entry.seq > maxSeq) maxSeq = entry.seq;
				}
			}
		}
		lastSeq = Math.max(lastSeq, maxSeq);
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
			// MSE 分段会反复请求同一 URL：只刷新时间。同 tab 交错请求多个
			// 视频时同一 URL 不一定相邻，需在整个列表里找
			const existing = list.find((entry) => entry.url === url);
			if (existing) {
				existing.ts = Date.now();
				existing.seq = nextSeq();
			} else {
				list.push({ url, ts: Date.now(), seq: nextSeq() });
				if (list.length > MAX_TRACKS_PER_TAB) list.splice(0, list.length - MAX_TRACKS_PER_TAB);
			}
			void persistTracks();
		},
		{ urls: ["*://*.douyinvod.com/*"] },
	);
	const tabs = (globalThis as any).browser?.tabs;
	tabs?.onRemoved?.addListener?.((tabId: number) => {
		if (tracksByTab.delete(tabId)) void persistTracks();
	});
}

/**
 * 查询指定 tab 窗口内捕获的音频轨地址，新→旧。
 * maxAgeMs：新鲜度窗口（默认签名时效 4h）。同一文件（签名参数不同）只保留
 * 最新的一条。返回顺序不代表归属——调用方必须按时长指纹校验。
 */
export async function listActiveAudioTrackUrls(
	tabId: number,
	maxAgeMs: number = ACTIVE_AUDIO_TRACK_TTL_MS,
): Promise<string[]> {
	await restoreTracks();
	const list = tracksByTab.get(tabId);
	if (!list?.length) return [];
	const now = Date.now();
	const latestByKey = new Map<string, AudioTrackEntry>();
	const isNewer = (candidate: AudioTrackEntry, current: AudioTrackEntry | undefined) =>
		!current || candidate.ts > current.ts ||
		(candidate.ts === current.ts && (candidate.seq ?? 0) > (current.seq ?? 0));
	for (const entry of list) {
		if (now - entry.ts > maxAgeMs) continue;
		// 签名参数会变，路径相同即同一文件
		const key = entry.url.split("?")[0];
		if (isNewer(entry, latestByKey.get(key))) latestByKey.set(key, entry);
	}
	return [...latestByKey.values()]
		.sort(
			(left, right) =>
				right.ts - left.ts || (right.seq ?? 0) - (left.seq ?? 0),
		)
		.map((entry) => entry.url);
}

/** 测试辅助：重置模块级状态（监听器由各自用例的 mock 承载）。 */
export function __resetMediaAudioWatchForTest(): void {
	tracksByTab.clear();
	initialized = false;
}
